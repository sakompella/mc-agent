import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AssistantMessage, createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type Message, type ToolResultMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import type { CompactionSettings } from "../../liveeval/src/run-spec.ts";
import { IMAGE_WINDOW, windowImages } from "../src/image-window.ts";
import { openMainLoop } from "../src/main-loop.ts";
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
		const sent = windowImages(messages);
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
		const before = windowImages(messages.slice(0, cut));
		const newImages = messages.slice(cut).some((message) => imagesOf(message) > 0);

		if (!newImages) expect(windowImages(messages).slice(0, cut)).toEqual([...before]);
		expect(windowImages(before)).toEqual([...before]);

		const requests = sinceCompaction(messages).map((index) => windowImages(messages.slice(0, index + 1)));

		const changedAt = requests.flatMap((request, image) => {
			const previous = requests[image - 1];

			return previous !== undefined && !Bun.deepEquals(request.slice(0, previous.length), previous) ? [image + 1] : [];
		});

		expect(changedAt.every((image, i) => image - (changedAt[i - 1] ?? 0) >= (i === 0 ? IMAGE_WINDOW.max + 1 : IMAGE_WINDOW.max - IMAGE_WINDOW.min + 1))).toBe(true);

		if (requests.length > IMAGE_WINDOW.max) expect(changedAt[0]).toBe(IMAGE_WINDOW.max + 1);
	});
});

type Faux = ReturnType<typeof fauxProvider>;

/** A main loop on the faux model `respond` answers, in a sim runtime whose workspace holds `frames`. */
const frameLoop = async (frames: readonly string[], respond: (faux: Faux) => (context: TranscriptContext) => AssistantMessage, compaction: CompactionSettings = {}) => {
	const t = await simRuntime({
		about: { harness: "programming-agent", objective: "look", set: SIM_SET, mainModel: "main", timeCapS: 60, tools: { available: TOOL_NAMES, disabled: [] }, imageWindow: IMAGE_WINDOW },
	});

	for (const frame of frames) writeFileSync(join(t.runtime.layout.workspace, frame), FRAME_PNG);
	const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId, input: ["text", "image"] }] });

	faux.setResponses([respond(faux)]);
	const models = createModels();

	models.setProvider(faux.provider);

	const loop = await openMainLoop({
		playedMs: () => 0,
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
	});

	return { t, loop };
};

const until = async (done: () => boolean): Promise<void> => {
	const end = performance.now() + 20_000;

	while (!done() && performance.now() < end) await Bun.sleep(20);
};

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
