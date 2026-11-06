import { expect, test } from "bun:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, type TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { IMAGE_WINDOW } from "../src/image-window.ts";
import { gameSummaryFor } from "../src/compaction.ts";
import { openMainLoop } from "../src/main-loop.ts";
import { TOOL_NAMES } from "../src/tool-names.ts";
import { hostEnv, readTrace, SIM_SET, simRuntime, testerSays } from "./support.ts";

const MODEL = { provider: "faux-main", modelId: "faux" } as const;

const COMPACTION = { reserve_tokens: 1_000, background_start_tokens: 100, keep_recent_tokens: 10, prompt: "game" } as const;

const OBJECTIVE = "Make an iron sword. After that, each iron ingot in your inventory when the run ends counts too.";

const ABOUT = {
	harness: "programming-agent",
	objective: OBJECTIVE,
	set: SIM_SET,
	mainModel: "main",
	timeCapS: 7200,
	tools: { available: TOOL_NAMES, disabled: [] },
	imageWindow: IMAGE_WINDOW,
	compaction: COMPACTION,
} as const;

const requestText = (context: TranscriptContext): string => JSON.stringify(context.messages);

test("a game run's compaction asks for its summary with the objective and the time left, traces the request beside the turns, and the conversation continues from that summary", async () => {
	const t = await simRuntime({ about: ABOUT });
	const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId, contextWindow: 10_000, maxTokens: 1_000 }] });
	const models = createModels();
	const summaryRequests: string[] = [];
	const turnRequests: string[] = [];

	const respond = (context: TranscriptContext) => {
		faux.appendResponses([respond]);
		const text = requestText(context);

		if (text.includes("<conversation>")) {
			summaryRequests.push(text);

			return fauxAssistantMessage(fauxText("## Objective\ngame summary of the walk"));
		}

		turnRequests.push(text);

		return fauxAssistantMessage(fauxText("ok"));
	};

	faux.setResponses([respond]);
	models.setProvider(faux.provider);

	const loop = await openMainLoop({
		playedMs: () => 0,
		leftMs: () => 3_725_000,
		runtime: t.runtime,
		storage: new MemoryStorage(),
		models,
		model: MODEL,
		alias: "main",
		instructions: "You play.",
		compaction: COMPACTION,
		gameSummary: { objective: OBJECTIVE },
		startEnv: () => hostEnv(t.runtime.layout.workspace),
		disabled: [],
	});

	const summarized = () => turnRequests.some((text) => text.includes("game summary of the walk"));

	for (let round = 0; round < 6 && !summarized(); round++) {
		await loop.deliver(testerSays(`walk ${"north ".repeat(200)}${round}`));
		await Bun.sleep(300);
	}

	const deadline = performance.now() + 10_000;

	while (!summarized() && performance.now() < deadline) await Bun.sleep(20);
	await loop.stop();

	expect(summaryRequests.length).toBeGreaterThan(0);

	for (const request of summaryRequests) {
		expect(request).toContain(OBJECTIVE);
		expect(request).toContain("Time left in the run: 1 hour 2 minutes 5 seconds.");
		expect(request).not.toContain("context summarization assistant");
	}

	expect(summarized()).toBe(true);
	const traced = readTrace(t.runtime.layout.trace).filter((line) => line.kind === "compaction");

	expect(traced).toHaveLength(summaryRequests.length);
	expect(traced[0]).toMatchObject({ name: "summary", status: "ok", attrs: { alias: "main", stopReason: "stop", tokens: { input: expect.any(Number), output: expect.any(Number) } } });
	await t.stop();
}, 60_000);

test("a run spec that names no prompt, or shelley, gets the game summary, and only stock the pi-durable one", () => {
	expect(gameSummaryFor(undefined, OBJECTIVE)).toEqual({ objective: OBJECTIVE });
	expect(gameSummaryFor({ reserve_tokens: 1_000 }, OBJECTIVE)).toEqual({ objective: OBJECTIVE });
	expect(gameSummaryFor({ prompt: "game" }, OBJECTIVE)).toEqual({ objective: OBJECTIVE });
	expect(gameSummaryFor({ prompt: "shelley" }, OBJECTIVE)).toEqual({ objective: OBJECTIVE });
	expect(gameSummaryFor({ prompt: "stock" }, OBJECTIVE)).toBeUndefined();
});
