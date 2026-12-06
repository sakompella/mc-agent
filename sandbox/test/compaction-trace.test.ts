import { expect, test } from "bun:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, type Message, type TranscriptContext } from "@earendil-works/pi-ai";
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
