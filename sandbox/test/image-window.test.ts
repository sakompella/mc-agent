import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AssistantMessage, createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type Message, type ToolResultMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import type { CompactionSettings } from "../../liveeval/src/run-spec.ts";
import { requestImagesOf } from "../src/ai-config.ts";
import { IMAGE_WINDOW, imageBytesFor, imageWindowFor, REQUEST_FRAME_BYTES, textBytesOf, windowImages, windowImagesIn } from "../src/image-window.ts";
import { DEFAULT_JPEG_QUALITY } from "../src/frame-format.ts";
import { type MainLoopOptions, openMainLoop } from "../src/main-loop.ts";
import { messageText } from "../src/records.ts";
import { TOOL_NAMES } from "../src/tool-names.ts";
import { hostEnv, SIM_SET, simRuntime, testerSays, untimed } from "./support.ts";

const MODEL = { provider: "faux-window", modelId: "faux" } as const;

const FRAME_PNG = new Uint8Array(readFileSync(join(import.meta.dir, "fixtures", "frame.png")));

const PLACEHOLDER = /^\[image (\S+) read at \d\d:\d\d:\d\d, dropped from context; read it again to see it\]$/;

const imagesOf = (message: Message): number => (message.role === "toolResult" ? message.content.filter((block) => block.type === "image").length : 0);

const SUMMARY_PREFIX = "The conversation history before this point was compacted";

/**
 * A conversation of turns, each a user message and an assistant message whose calls each read an image or a text file, followed by their results.
 * When it was compacted, a summary comes first, stamped after the turns the compaction kept and before the turns that came after it.
 */
const conversation = gs.composite((tc): Message[] => {
	const turns = (): boolean[][] => Array.from({ length: tc.draw(gs.integers({ minValue: 0, maxValue: 100 })) }, () => tc.draw(gs.arrays(gs.booleans(), { minSize: 1, maxSize: 4 })));
	const kept = turns();
	const after = turns();
	const compacted = tc.draw(gs.booleans());
	let call = 0;
	let clock = Date.UTC(2026, 9, 28, 12);
	const at = (): number => (clock += 1000);

	const messagesOf = (reads: boolean[], turn: number): Message[] => {
		const user: Message = { role: "user", content: `turn ${turn}`, timestamp: at() };
		const calls = reads.map((image) => ({ id: `call-${++call}`, image, path: `/work/${image ? "frame" : "notes"}-${call}.${image ? "png" : "txt"}` }));

		const results = calls.map(({ id, image, path }): ToolResultMessage => ({
			role: "toolResult",
			toolCallId: id,
			toolName: "read",
			content: image ? [{ type: "image", data: `png-${path}`, mimeType: "image/png" }] : [{ type: "text", text: `text of ${path}` }],
			isError: false,
			timestamp: at(),
		}));

		return [user, { ...fauxAssistantMessage(calls.map(({ id, path }) => ({ ...fauxToolCall("read", { path }), id }))), stopReason: "toolUse" }, ...results];
	};

	const before = kept.flatMap(messagesOf);
	const summary: Message = { role: "user", content: `${SUMMARY_PREFIX} into the following summary`, timestamp: at() };

	return [...(compacted ? [summary] : []), ...before, ...after.flatMap((reads, turn) => messagesOf(reads, kept.length + turn))];
});

/** The indices of the image-bearing results newer than the conversation's first message, which a compaction stamps after the results it keeps. */
const sinceCompaction = (messages: readonly Message[]): number[] => messages.flatMap((message, index) => (imagesOf(message) > 0 && message.timestamp >= (messages[0]?.timestamp ?? 0) ? [index] : []));

test("property: a request keeps the images of only the newest image-bearing results since the last compaction, all of them up to the window's max and at least its min; the others become a line naming the path, and everything else is unchanged", () => {
	hegel.test((tc) => {
		const messages = tc.draw(conversation);
		const stored = structuredClone(messages);
		const sent = windowImages(Infinity)(messages);
		const newer = sinceCompaction(messages);
		const kept = sent.reduce((sum, message) => sum + imagesOf(message), 0);
		const newest = new Set(newer.slice(newer.length - kept));

		expect(messages).toEqual(stored);

		if (newer.length <= IMAGE_WINDOW.max) expect(kept).toBe(newer.length);
		expect(kept).toBeLessThanOrEqual(IMAGE_WINDOW.max);
		expect(kept).toBeGreaterThanOrEqual(Math.min(newer.length, IMAGE_WINDOW.min));
		expect(sent.map((message) => [message.role, message.role === "toolResult" ? message.toolCallId : null])).toEqual(
			messages.map((message) => [message.role, message.role === "toolResult" ? message.toolCallId : null]),
		);
		messages.forEach((original, index) => {
			const message = sent[index];

			if (imagesOf(original) === 0 || newest.has(index)) expect(message).toEqual(original);
			else
				expect(message?.role === "toolResult" ? message.content.map((block) => (block.type === "text" ? PLACEHOLDER.exec(block.text)?.[1] : null)) : message).toEqual([
					`/work/frame-${original.role === "toolResult" ? original.toolCallId.slice(5) : ""}.png`,
				]);
		});
	});
});

test("property: as images come after a compaction, a request's prefix changes first at the image past the window's max and then at most once per max - min + 1 new images, and never without a new image", () => {
	hegel.test((tc) => {
		const messages = tc.draw(conversation);
		const cut = tc.draw(gs.integers({ minValue: 0, maxValue: messages.length }));
		const before = windowImages(Infinity)(messages.slice(0, cut));
		const newImages = messages.slice(cut).some((message) => imagesOf(message) > 0);

		if (!newImages) expect(windowImages(Infinity)(messages).slice(0, cut)).toEqual([...before]);
		expect(windowImages(Infinity)(before)).toEqual([...before]);

		const requests = sinceCompaction(messages).map((index) => windowImages(Infinity)(messages.slice(0, index + 1)));

		const changedAt = requests.flatMap((request, image) => {
			const previous = requests[image - 1];

			return previous !== undefined && !Bun.deepEquals(request.slice(0, previous.length), previous) ? [image + 1] : [];
		});

		expect(changedAt.every((image, i) => image - (changedAt[i - 1] ?? 0) >= (i === 0 ? IMAGE_WINDOW.max + 1 : IMAGE_WINDOW.max - IMAGE_WINDOW.min + 1))).toBe(true);

		if (requests.length > IMAGE_WINDOW.max) expect(changedAt[0]).toBe(IMAGE_WINDOW.max + 1);
	});
});

/** Image-bearing read results with images of the drawn sizes in bytes, in order, after a user message. */
const sizedImages = (sizes: readonly number[]): Message[] => [
	{ role: "user", content: "look", timestamp: 1 },
	...sizes.map((size, i): ToolResultMessage => ({
		role: "toolResult",
		toolCallId: `call-${i}`,
		toolName: "read",
		content: [{ type: "image", data: "x".repeat(size), mimeType: "image/png" }],
		isError: false,
		timestamp: 2 + i,
	})),
];

test("property: a request keeps its images within the byte budget, all but the newest when that one alone passes it, and a later request drops the images an earlier one dropped", () => {
	hegel.test((tc) => {
		const sizes = tc.draw(gs.arrays(gs.integers({ minValue: 1, maxValue: 1_000 }), { maxSize: 40 }));
		const budget = tc.draw(gs.integers({ minValue: 0, maxValue: 5_000 }));
		const messages = sizedImages(sizes);
		const keptOf = (request: readonly Message[]): boolean[] => request.slice(1).map((message) => imagesOf(message) > 0);
		const requests = sizes.map((_, i) => keptOf(windowImages(budget)(messages.slice(0, i + 2))));

		requests.forEach((kept, i) => {
			const keptBytes = sizes.slice(0, i + 1).reduce((sum, size, j) => sum + (kept[j] === true ? size : 0), 0);

			expect(kept[i]).toBe(true);

			if (kept.filter(Boolean).length > 1) expect(keptBytes).toBeLessThanOrEqual(budget);
			expect(kept.slice(kept.indexOf(true))).not.toContain(false);
			expect(kept.slice(0, (requests[i - 1] ?? []).length).map((each, j) => each || (requests[i - 1]?.[j] ?? false))).toEqual(requests[i - 1] ?? []);
		});
	});
});

test("property: on a route that takes ten images a request, no request keeps more than ten, or fewer than the newest eight until a compaction", () => {
	hegel.test((tc) => {
		const count = tc.draw(gs.integers({ minValue: 1, maxValue: 100 }));
		const messages = sizedImages(Array.from({ length: count }, () => 1));

		for (let n = 1; n <= count; n++) {
			const kept = windowImages(Infinity, imageWindowFor(10))(messages.slice(0, n + 1)).filter((message) => imagesOf(message) > 0).length;

			expect(kept).toBeLessThanOrEqual(10);
			expect(kept).toBeGreaterThanOrEqual(Math.min(n, 8));
		}
	});
});

test("a route's image window is the main window cut to the images it takes", () => {
	expect(imageWindowFor(Infinity)).toEqual(IMAGE_WINDOW);
	expect(imageWindowFor(10)).toEqual({ min: 8, max: 10 });
	expect(imageWindowFor(4)).toEqual({ min: 4, max: 4 });
	expect(imageWindowFor(requestImagesOf("cerebras")).max).toBe(10);
	expect(imageWindowFor(requestImagesOf("cerebras", "qwen-3.8-27b")).max).toBe(10);
	expect(requestImagesOf("cerebras", "moonshotai-kimi-k3.1-pro-trial")).toBe(10);
	expect(imageWindowFor(requestImagesOf("anthropic"))).toEqual(IMAGE_WINDOW);
});

const frameMessage = (at: number, imageBytes: number): Message => ({
	role: "toolResult",
	toolCallId: `call-${at}`,
	toolName: "read",
	content: [
		{ type: "text", text: "Read image file [image/png]" },
		{ type: "image", mimeType: "image/png", data: "x".repeat(imageBytes) },
	],
	isError: false,
	timestamp: at,
});

test("the image budget is the route's request limit less the request's frame allowance and its text, and none past it", () => {
	expect(imageBytesFor(8_000_000, 500_000)).toBe(8_000_000 - REQUEST_FRAME_BYTES - 500_000);
	expect(imageBytesFor(1_000_000, 2_000_000)).toBe(0);
});

test("a request's text is its messages without their images, so a frame adds none of its bytes", () => {
	const small = textBytesOf([frameMessage(1, 10)]);

	expect(textBytesOf([frameMessage(1, 1_000_000)])).toBe(small);
	expect(small).toBeLessThan(1_000);
});

test("a model with a 1M window that has used little of it keeps its recent frames, and one whose text fills the request's limit drops them", () => {
	const frames = Array.from({ length: 40 }, (_, i) => frameMessage(i + 1, 150_000));
	const kept = (messages: readonly Message[]): number => messages.filter((message) => imagesOf(message) > 0).length;

	expect(kept(windowImagesIn(8_000_000, imageWindowFor(100))(frames))).toBe(frames.length);

	const text: Message = { role: "user", content: "y".repeat(7_600_000), timestamp: 0 };

	expect(kept(windowImagesIn(8_000_000, imageWindowFor(100))([text, ...frames]))).toBeLessThan(IMAGE_WINDOW.min + 1);
});

type Faux = ReturnType<typeof fauxProvider>;

/** A main loop on the faux model `respond` answers, in a sim runtime whose workspace holds `frames`. */
const frameLoop = async (
	frames: readonly string[],
	respond: (faux: Faux) => (context: TranscriptContext) => AssistantMessage,
	compaction: CompactionSettings = {},
	requestBytes?: number,
	extra: Pick<MainLoopOptions, "frames" | "frameFormat"> = {},
) => {
	const t = await simRuntime({
		about: { harness: "programming-agent", objective: "look", set: SIM_SET, mainModel: "main", timeCapS: 60, tools: { available: TOOL_NAMES, disabled: [] }, imageWindow: IMAGE_WINDOW },
	});

	for (const frame of frames) writeFileSync(join(t.runtime.layout.workspace, frame), FRAME_PNG);
	const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId, input: ["text", "image"], contextWindow: CONTEXT_WINDOW }] });

	faux.setResponses([respond(faux)]);
	const models = createModels();

	models.setProvider(faux.provider);

	const loop = await openMainLoop({
		playedMs: () => 0,
		segmentPlayedMs: () => 0,
		leftMs: () => 0,
		player: null,
		objective: "Make a crafting table.",
		runtime: t.runtime,
		storage: new MemoryStorage(),
		models,
		model: MODEL,
		alias: "main",
		instructions: "You play.",
		startEnv: () => hostEnv(t.runtime.layout.workspace, t.runtime.layout.socket),
		disabled: [],
		compaction,
		requestBytes,
		...extra,
	});

	return { t, loop };
};

const until = async (done: () => boolean): Promise<void> => {
	const end = performance.now() + 20_000;

	while (!done() && performance.now() < end) await Bun.sleep(20);
};

const CONTEXT_WINDOW = 1_000_000;

const resultsOf = (request: readonly Message[]): string[] =>
	request.flatMap((message) => (message.role === "toolResult" ? [message.content[0]?.type === "image" ? "image" : (PLACEHOLDER.exec(message.content[0]?.text ?? "")?.[1] ?? "text")] : []));

test("the main loop sends a conversation of 70 frame reads, past the window's max of 64 once, with the newest 13 frames and 57 lines in their places, and keeps all 70 in the stored conversation", async () => {
	const frames = Array.from({ length: 70 }, (_, i) => `frame-${i}.png`);
	const requests: Message[][] = [];

	const { t, loop } = await frameLoop(frames, (faux) => {
		const respond = (context: TranscriptContext): AssistantMessage => {
			faux.appendResponses([respond]);
			requests.push(context.messages.filter((message) => message.role !== "system"));
			const last = context.messages.at(-1);

			if (last?.role === "user" && untimed(messageText(last.content)) === "Chat from tester: look")
				return fauxAssistantMessage(
					frames.map((path) => fauxToolCall("read", { path })),
					{ stopReason: "toolUse" },
				);

			return fauxAssistantMessage(fauxText("ok"));
		};

		return respond;
	});

	try {
		await loop.deliver(testerSays("look"));
		await until(() => requests.length >= 2);
		await loop.stop();

		const results = (requests.at(-1) ?? []).filter((message): message is ToolResultMessage => message.role === "toolResult");

		expect(results.map((result) => result.toolCallId)).toEqual(
			(requests.at(-1) ?? []).flatMap((message) => (message.role === "assistant" ? message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])) : [])),
		);
		expect(resultsOf(requests.at(-1) ?? [])).toEqual([...frames.slice(0, 57), ...Array.from({ length: 13 }, () => "image")]);
		expect(readFileSync(t.runtime.layout.conversation, "utf8").match(/^\[result read\] \[image\] /gm)).toHaveLength(70);
	} finally {
		await loop.stop();
		await t.stop();
	}
}, 60_000);

test("on a route whose request limit leaves room for three and a half frames, the main loop sends a conversation of nine frame reads with the newest three as images", async () => {
	const frames = Array.from({ length: 9 }, (_, i) => `frame-${i}.png`);
	const frameBytes = Buffer.from(FRAME_PNG).toString("base64").length;
	const requests: Message[][] = [];

	const { t, loop } = await frameLoop(
		frames,
		(faux) => {
			const respond = (context: TranscriptContext): AssistantMessage => {
				faux.appendResponses([respond]);
				requests.push(context.messages.filter((message) => message.role !== "system"));
				const last = context.messages.at(-1);

				if (last?.role === "user" && untimed(messageText(last.content)) === "Chat from tester: look")
					return fauxAssistantMessage(
						frames.map((path) => fauxToolCall("read", { path })),
						{ stopReason: "toolUse" },
					);

				return fauxAssistantMessage(fauxText("ok"));
			};

			return respond;
		},
		{},
		REQUEST_FRAME_BYTES + Math.floor(3.5 * frameBytes),
	);

	try {
		await loop.deliver(testerSays("look"));
		await until(() => requests.length >= 2);
		await loop.stop();
		expect(resultsOf(requests.at(-1) ?? [])).toEqual([...frames.slice(0, 6), "image", "image", "image"]);
	} finally {
		await loop.stop();
		await t.stop();
	}
}, 60_000);

/** A main loop that reads each of `frames` in one turn, its requests collected, under `requestBytes` and with `extra`; `sent` is each tool result of the last request, as the model got it. */
const readingLoop = async (frames: readonly string[], requestBytes: number, extra: Pick<MainLoopOptions, "frames" | "frameFormat">) => {
	const requests: Message[][] = [];

	const { t, loop } = await frameLoop(
		frames,
		(faux) => {
			const respond = (context: TranscriptContext): AssistantMessage => {
				faux.appendResponses([respond]);
				requests.push(context.messages.filter((message) => message.role !== "system"));
				const last = context.messages.at(-1);

				if (last?.role === "user" && untimed(messageText(last.content)) === "Chat from tester: look")
					return fauxAssistantMessage(
						frames.map((path) => fauxToolCall("read", { path })),
						{ stopReason: "toolUse" },
					);

				return fauxAssistantMessage(fauxText("ok"));
			};

			return respond;
		},
		{},
		requestBytes,
		extra,
	);

	try {
		await loop.deliver(testerSays("look"));
		await until(() => requests.length >= 2);
		await loop.stop();

		const sent = (requests.at(-1) ?? []).flatMap((message) => (message.role === "toolResult" ? [message.content[0]] : []));

		return { sent, stored: readFileSync(t.runtime.layout.conversation, "utf8") };
	} finally {
		await loop.stop();
		await t.stop();
	}
};

test("with JPEG frames, a request limit that leaves room for three and a half PNG frames holds all nine, each a JPEG under half the PNG's bytes, counted as the JPEG's bytes", async () => {
	const frames = Array.from({ length: 9 }, (_, i) => `frame-${i}.png`);
	const pngBytes = Buffer.from(FRAME_PNG).toString("base64").length;
	const requestBytes = REQUEST_FRAME_BYTES + Math.floor(3.5 * pngBytes);
	const png = await readingLoop(frames, requestBytes, {});
	const jpeg = await readingLoop(frames, requestBytes, { frameFormat: { kind: "jpeg", quality: DEFAULT_JPEG_QUALITY } });
	const images = (results: typeof jpeg.sent) => results.flatMap((block) => (block?.type === "image" ? [block] : []));

	expect(images(png.sent).map((block) => block.mimeType)).toEqual(["image/png", "image/png", "image/png"]);
	expect(images(jpeg.sent).map((block) => block.mimeType)).toEqual(Array.from({ length: 9 }, () => "image/jpeg"));
	expect(images(jpeg.sent).every((block) => block.data.length < pngBytes / 2)).toBe(true);
}, 60_000);

test("with frames off, a main loop set to JPEG frames still sends no image, and its read refuses the file", async () => {
	const { sent } = await readingLoop(["frame-0.png"], Infinity, { frames: false, frameFormat: { kind: "jpeg", quality: DEFAULT_JPEG_QUALITY } });

	expect(sent.map((block) => block?.type)).toEqual(["text"]);
	expect(sent[0]).toMatchObject({ text: expect.stringContaining("FramesOff") });
}, 60_000);

test("after a compaction, the main loop sends the frames it kept from before it as lines and the frames read since as images", async () => {
	const frames = Array.from({ length: 10 }, (_, i) => `frame-${i}.png`);
	const requests: Message[][] = [];
	let turns = 0;

	const { t, loop } = await frameLoop(
		frames,
		(faux) => {
			const respond = (context: TranscriptContext): AssistantMessage => {
				faux.appendResponses([respond]);
				const last = context.messages.at(-1);

				if (last?.role === "user" && messageText(last.content).includes("<conversation>")) return fauxAssistantMessage(fauxText("the summary"));
				requests.push(context.messages.filter((message) => message.role !== "system"));

				if (last?.role === "user" && untimed(messageText(last.content)) === "Chat from tester: look")
					return fauxAssistantMessage(
						frames.slice(2 * turns, 2 * ++turns).map((path) => fauxToolCall("read", { path })),
						{ stopReason: "toolUse" },
					);

				return fauxAssistantMessage(fauxText("ok"));
			};

			return respond;
		},
		{ background_start_tokens: 1_000, keep_recent_tokens: 4_000 },
	);

	const compacted = (request: readonly Message[] | undefined): boolean => request?.[0]?.role === "user" && messageText(request[0].content).startsWith(SUMMARY_PREFIX);

	try {
		while (turns < frames.length / 2 && !compacted(requests.at(-1))) {
			const seen = requests.length;

			await loop.deliver(testerSays("look"));
			await until(() => requests.length >= seen + 2);
		}

		await loop.stop();
		const sent = resultsOf(requests.at(-1) ?? []);

		expect(compacted(requests.at(-1))).toBe(true);
		expect(sent.length).toBeGreaterThan(2);
		expect(sent).toEqual([...frames.slice(2 * turns - sent.length, 2 * turns - 2), "image", "image"]);
	} finally {
		await loop.stop();
		await t.stop();
	}
}, 60_000);
