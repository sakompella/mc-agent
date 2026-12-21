import { expect, test } from "bun:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type Message, type TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { IMAGE_WINDOW } from "../src/image-window.ts";
import { openMainLoop } from "../src/main-loop.ts";
import { TOOL_NAMES } from "../src/tool-names.ts";
import { hostEnv, readTrace, SIM_SET, simRuntime, testerSays } from "./support.ts";

const MODEL = { provider: "faux-main", modelId: "faux" } as const;

const ABOUT = { harness: "programming-agent", objective: "walk", set: SIM_SET, mainModel: "main", timeCapS: 60, tools: { available: TOOL_NAMES, disabled: [] }, imageWindow: IMAGE_WINDOW } as const;

const asksForSummary = (context: TranscriptContext): boolean =>
	context.messages.some((message: Message) => message.role === "system" && JSON.stringify(message.content).includes("context summarization assistant"));

test("a compaction's summary requests are trace lines with their tokens, cost and play time, beside the turns, and a model with no price records both costs as unknown, null", async () => {
	const t = await simRuntime({ about: ABOUT });
	const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId, contextWindow: 10_000, maxTokens: 1_000 }] });
	const models = createModels();

	const respond = (context: TranscriptContext) => {
		faux.appendResponses([respond]);

		return fauxAssistantMessage(fauxText(asksForSummary(context) ? "## Goal\nwalk" : "ok"));
	};

	faux.setResponses([respond]);
	models.setProvider(faux.provider);

	const loop = await openMainLoop({
		playedMs: () => 0,
		segmentPlayedMs: () => 42_000,
		leftMs: () => 0,
		player: null,
		objective: "Make a crafting table.",
		runtime: t.runtime,
		storage: new MemoryStorage(),
		models,
		model: MODEL,
		alias: "main",
		priced: false,
		instructions: "You play.",
		compaction: { reserve_tokens: 1_000, background_start_tokens: 100, keep_recent_tokens: 10 },
		startEnv: () => hostEnv(t.runtime.layout.workspace),
		disabled: [],
	});

	const compactions = () => readTrace(t.runtime.layout.trace).filter((line) => line.kind === "compaction");

	for (let round = 0; round < 6 && compactions().length === 0; round++) {
		await loop.deliver(testerSays(`walk ${"north ".repeat(200)}${round}`));
		await Bun.sleep(300);
	}

	const deadline = performance.now() + 10_000;

	while (compactions().length === 0 && performance.now() < deadline) await Bun.sleep(20);
	await loop.stop();

	const [summary] = compactions();

	expect(summary).toMatchObject({ name: "summary", status: "ok", attrs: { alias: "main", stopReason: "stop", cost: null, playedMs: 42_000, tokens: { output: expect.any(Number) } } });
	expect(summary?.attrs["tokens"]).toMatchObject({ input: expect.any(Number) });
	expect(readTrace(t.runtime.layout.trace).find((line) => line.kind === "turn")).toMatchObject({ attrs: { playedMs: 42_000, cost: null } });
	await t.stop();
}, 60_000);

test("a task child's summary is a trace line under the child's own turn, not the main conversation's", async () => {
	const t = await simRuntime({ about: ABOUT });
	const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId, contextWindow: 10_000, maxTokens: 1_000 }] });
	const models = createModels();

	const text = (message: Message): string => (message.role === "assistant" ? "" : JSON.stringify(message.content));
	const child = (context: TranscriptContext): boolean => context.messages.some((message) => message.role === "user" && text(message).includes("You are a subagent with task"));

	const respond = (context: TranscriptContext) => {
		faux.appendResponses([respond]);

		if (asksForSummary(context)) return fauxAssistantMessage(fauxText("## Goal\nwalk"));

		if (child(context))
			return context.messages.at(-1)?.role === "toolResult" ? fauxAssistantMessage(fauxText("done")) : fauxAssistantMessage([fauxToolCall("read", { path: "nothing.txt" })], { stopReason: "toolUse" });

		return text(context.messages.at(-1) ?? { role: "user", content: "", timestamp: 0 }).includes("Chat from tester")
			? fauxAssistantMessage([fauxToolCall("task", { description: "walk", prompt: `walk ${"north ".repeat(400)}` })], { stopReason: "toolUse" })
			: fauxAssistantMessage(fauxText("ok"));
	};

	faux.setResponses([respond]);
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
		compaction: { reserve_tokens: 1_000, background_start_tokens: 100, keep_recent_tokens: 10 },
		startEnv: () => hostEnv(t.runtime.layout.workspace),
		startForkEnv: () => hostEnv(t.runtime.layout.workspace, t.runtime.layout.forkSocket),
		disabled: [],
	});

	const lines = () => readTrace(t.runtime.layout.trace);
	const deadline = performance.now() + 20_000;

	await loop.deliver(testerSays("go"));

	while (
		!lines().some((line) => line.kind === "turn" && line.name === "task" && lines().some((summary) => summary.kind === "compaction" && summary.parent === line.span)) &&
		performance.now() < deadline
	)
		await Bun.sleep(20);
	await loop.stop();
	const childTurns = lines().flatMap((line) => (line.kind === "turn" && line.name === "task" ? [line.span] : []));
	const summaries = lines().filter((line) => line.kind === "compaction");

	expect(summaries.some((line) => line.parent !== null && childTurns.includes(line.parent))).toBe(true);
	await t.stop();
}, 60_000);
