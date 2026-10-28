import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AssistantMessage, createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type Message, type ToolResultMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { IMAGE_WINDOW, windowImages } from "../src/image-window.ts";
import { openMainLoop } from "../src/main-loop.ts";
import { messageText } from "../src/records.ts";
import { TOOL_NAMES } from "../src/tool-names.ts";
import { hostEnv, SIM_SET, simRuntime, testerSays, untimed } from "./support.ts";

const MODEL = { provider: "faux-window", modelId: "faux" } as const;

const FRAME_PNG = new Uint8Array(readFileSync(join(import.meta.dir, "fixtures", "frame.png")));

const PLACEHOLDER = /^\[image (\S+) read at \d\d:\d\d:\d\d, dropped from context; read it again to see it\]$/;

const imagesOf = (message: Message): number => (message.role === "toolResult" ? message.content.filter((block) => block.type === "image").length : 0);

/** A conversation of turns, each a user message and an assistant message whose calls each read an image or a text file, followed by their results. */
const conversation = gs.composite((tc): Message[] => {
	const turns = tc.draw(gs.arrays(gs.arrays(gs.booleans(), { maxSize: 4 }), { maxSize: 12 }));
	let call = 0;

	return turns.flatMap((reads, turn): Message[] => {
		const calls = reads.map((image) => ({ id: `call-${++call}`, image, path: `/work/${image ? "frame" : "notes"}-${call}.${image ? "png" : "txt"}` }));

		const results = calls.map(({ id, image, path }): ToolResultMessage => ({
			role: "toolResult",
			toolCallId: id,
			toolName: "read",
			content: image ? [{ type: "image", data: `png-${path}`, mimeType: "image/png" }] : [{ type: "text", text: `text of ${path}` }],
			isError: false,
			timestamp: Date.UTC(2026, 9, 28, 12, 0, call),
		}));

		return [
			{ role: "user", content: `turn ${turn}`, timestamp: 0 },
			{ ...fauxAssistantMessage(calls.map(({ id, path }) => ({ ...fauxToolCall("read", { path }), id }))), stopReason: "toolUse" },
			...results,
		];
	});
});

test("property: a request keeps the images of only the newest image-bearing results; the others become a line naming the path, and everything else is unchanged", () => {
	hegel.test((tc) => {
		const messages = tc.draw(conversation);
		const stored = structuredClone(messages);
		const sent = windowImages(messages);
		const bearing = messages.flatMap((message, index) => (imagesOf(message) > 0 ? [index] : []));
		const kept = new Set(bearing.slice(-IMAGE_WINDOW));

		expect(messages).toEqual(stored);
		expect(sent.map((message) => [message.role, message.role === "toolResult" ? message.toolCallId : null])).toEqual(
			messages.map((message) => [message.role, message.role === "toolResult" ? message.toolCallId : null]),
		);
		messages.forEach((original, index) => {
			const message = sent[index];

			if (imagesOf(original) === 0 || kept.has(index)) expect(message).toEqual(original);
			else
				expect(message?.role === "toolResult" ? message.content.map((block) => (block.type === "text" ? PLACEHOLDER.exec(block.text)?.[1] : null)) : message).toEqual([
					`/work/frame-${original.role === "toolResult" ? original.toolCallId.slice(5) : ""}.png`,
				]);
		});
		expect(sent.reduce((sum, message) => sum + imagesOf(message), 0)).toBe(Math.min(bearing.length, IMAGE_WINDOW));
	});
});

test("property: a request's prefix changes only when a new image comes, so the provider's cache of it holds", () => {
	hegel.test((tc) => {
		const messages = tc.draw(conversation);
		const cut = tc.draw(gs.integers({ minValue: 0, maxValue: messages.length }));
		const before = windowImages(messages.slice(0, cut));
		const newImages = messages.slice(cut).some((message) => imagesOf(message) > 0);

		if (!newImages) expect(windowImages(messages).slice(0, cut)).toEqual([...before]);
		expect(windowImages(before)).toEqual([...before]);
	});
});

test("the main loop sends a conversation of 20 frame reads with the newest 8 frames and 12 lines in their places, and keeps all 20 in the stored conversation", async () => {
	const t = await simRuntime({
		about: { harness: "programming-agent", objective: "look", set: SIM_SET, mainModel: "main", timeCapS: 60, tools: { available: TOOL_NAMES, disabled: [] }, imageWindow: IMAGE_WINDOW },
	});

	const frames = Array.from({ length: 20 }, (_, i) => `frame-${i}.png`);

	for (const frame of frames) writeFileSync(join(t.runtime.layout.workspace, frame), FRAME_PNG);
	const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId, input: ["text", "image"] }] });
	const requests: Message[][] = [];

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

	faux.setResponses([respond]);
	const models = createModels();

	models.setProvider(faux.provider);

	const loop = await openMainLoop({
		playedMs: () => 0,
		leftMs: () => 0,
		runtime: t.runtime,
		storage: new MemoryStorage(),
		models,
		model: MODEL,
		alias: "main",
		instructions: "You play.",
		startEnv: () => hostEnv(t.runtime.layout.workspace, t.runtime.layout.socket),
		disabled: [],
	});

	try {
		await loop.deliver(testerSays("look"));

		const end = performance.now() + 20_000;

		while (requests.length < 2 && performance.now() < end) await Bun.sleep(20);
		await loop.stop();

		const results = (requests.at(-1) ?? []).filter((message): message is ToolResultMessage => message.role === "toolResult");

		expect(results.map((result) => result.toolCallId)).toEqual(
			(requests.at(-1) ?? []).flatMap((message) => (message.role === "assistant" ? message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])) : [])),
		);
		expect(results.map((result) => (result.content[0]?.type === "image" ? "image" : PLACEHOLDER.exec(result.content[0]?.text ?? "")?.[1]))).toEqual([
			...frames.slice(0, 12),
			...Array.from({ length: 8 }, () => "image"),
		]);
		expect(readFileSync(t.runtime.layout.conversation, "utf8").match(/^\[result read\] \[image\] /gm)).toHaveLength(20);
	} finally {
		await loop.stop();
		await t.stop();
	}
}, 60_000);
