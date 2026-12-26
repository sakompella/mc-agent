import { expect, test } from "bun:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, type FauxResponseFactory, type TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { IMAGE_WINDOW } from "../src/image-window.ts";
import { openMainLoop } from "../src/main-loop.ts";
import { summaryTime } from "../src/main-loop/event-text.ts";
import { runStarted } from "../src/main-loop/prompts.ts";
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

/** A main loop on faux models whose context passes the compaction thresholds until a game summary written by `writer`, or the main model, comes back: the summary requests with the model each went to, the turns' requests and the trace. */
const summaryRun = async (writer?: { model: { provider: string; modelId: string }; alias: string; effort?: "high" }) => {
	const t = await simRuntime({ about: ABOUT });

	const faux = fauxProvider({
		provider: MODEL.provider,
		models: [
			{ id: MODEL.modelId, contextWindow: 10_000, maxTokens: 1_000 },
			{ id: "strong", contextWindow: 10_000, maxTokens: 500 },
		],
	});

	const models = createModels();
	const summaryRequests: { text: string; model: string; maxTokens: number | undefined; reasoning: string | undefined }[] = [];
	const turnRequests: string[] = [];

	const respond: FauxResponseFactory = (context, options, _state, model) => {
		faux.appendResponses([respond]);
		const text = requestText(context);

		if (text.includes("<conversation>")) {
			summaryRequests.push({ text, model: model.id, maxTokens: options?.maxTokens, reasoning: options?.reasoning });

			return fauxAssistantMessage(fauxText("## Objective\ngame summary of the walk"));
		}

		turnRequests.push(text);

		return fauxAssistantMessage(fauxText("ok"));
	};

	faux.setResponses([respond]);
	models.setProvider(faux.provider);

	const loop = await openMainLoop({
		playedMs: () => 3_475_000,
		segmentPlayedMs: () => 0,
		leftMs: () => 3_725_000,
		player: null,
		objective: OBJECTIVE,
		runtime: t.runtime,
		storage: new MemoryStorage(),
		models,
		model: MODEL,
		alias: "main",
		instructions: "You play.",
		compaction: COMPACTION,
		summaryWriter: writer,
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
	const traced = readTrace(t.runtime.layout.trace).filter((line) => line.kind === "compaction");

	await t.stop();

	return { summaryRequests, summarized: summarized(), traced };
};

test("a game run's compaction asks for its summary with the objective and the run's time, traces the request beside the turns, and the conversation continues from that summary", async () => {
	const { summaryRequests, summarized, traced } = await summaryRun();

	expect(summaryRequests.length).toBeGreaterThan(0);

	for (const request of summaryRequests) {
		expect(request.text).toContain(OBJECTIVE);
		expect(request.text).toContain("written at 0:57:55 elapsed; the run ends at 2:00:00 elapsed");
		expect(request.text).not.toContain("Time left");
		expect(request.text).not.toContain("context summarization assistant");
		expect(request.model).toBe(MODEL.modelId);
	}

	expect(summarized).toBe(true);
	expect(traced).toHaveLength(summaryRequests.length);
	expect(traced[0]).toMatchObject({ name: "summary", status: "ok", attrs: { alias: "main", stopReason: "stop", tokens: { input: expect.any(Number), output: expect.any(Number) } } });
}, 60_000);

test("a summary's time ends at the run's cap to the second, also in a continued run whose clock has fractions of a millisecond", () => {
	const playedMs = 2278.051 * 1000 + 1_852_235.665;

	expect(summaryTime(playedMs, 7_200_000 - playedMs)).toEndWith("the run ends at 2:00:00 elapsed");
	expect(summaryTime(7_199_999.4, 0.1)).toEndWith("the run ends at 2:00:00 elapsed");
});

test("a run whose summaries another alias writes sends each summary request to that alias's model, at its effort and answer limit, and traces it under that alias", async () => {
	const { summaryRequests, summarized, traced } = await summaryRun({ model: { provider: MODEL.provider, modelId: "strong" }, alias: "opus", effort: "high" });

	expect(summaryRequests.length).toBeGreaterThan(0);
	expect(summaryRequests.every((request) => request.model === "strong" && request.reasoning === "high" && request.maxTokens === 500)).toBe(true);
	expect(summarized).toBe(true);
	expect(traced[0]).toMatchObject({ name: "summary", attrs: { alias: "opus" } });
}, 60_000);

test("a stock run's compaction keeps the objective: each request after the summary is sent it again before the summary, as the first message stated it", async () => {
	const t = await simRuntime({ about: { ...ABOUT, compaction: { ...COMPACTION, prompt: "stock" } } });
	const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId, contextWindow: 10_000, maxTokens: 1_000 }] });
	const models = createModels();
	const turnRequests: TranscriptContext[] = [];

	const respond = (context: TranscriptContext) => {
		faux.appendResponses([respond]);

		if (requestText(context).includes("<conversation>")) return fauxAssistantMessage(fauxText("## Goal\nstock summary of the walk"));
		turnRequests.push(context);

		return fauxAssistantMessage(fauxText("ok"));
	};

	faux.setResponses([respond]);
	models.setProvider(faux.provider);

	const loop = await openMainLoop({
		playedMs: () => 0,
		segmentPlayedMs: () => 0,
		leftMs: () => 3_725_000,
		player: null,
		objective: OBJECTIVE,
		runtime: t.runtime,
		storage: new MemoryStorage(),
		models,
		model: MODEL,
		alias: "main",
		instructions: "You play.",
		compaction: { ...COMPACTION, prompt: "stock" },
		startEnv: () => hostEnv(t.runtime.layout.workspace),
		disabled: [],
	});

	const summarized = () => turnRequests.some((context) => requestText(context).includes("stock summary of the walk"));

	await loop.deliver({ kind: "run-started", objective: OBJECTIVE, seconds: 7200 });

	for (let round = 0; round < 6 && !summarized(); round++) {
		await loop.deliver(testerSays(`walk ${"north ".repeat(200)}${round}`));
		await Bun.sleep(300);
	}

	const deadline = performance.now() + 10_000;

	while (!summarized() && performance.now() < deadline) await Bun.sleep(20);
	await loop.stop();

	const texts = (context: TranscriptContext): string[] => context.messages.flatMap((message) => (message.role === "user" ? [JSON.stringify(message.content)] : []));
	const first = turnRequests[0];
	const last = turnRequests.at(-1);

	expect(first === undefined ? [] : texts(first)[0]).toContain(JSON.stringify(runStarted(OBJECTIVE, 7200)).slice(1, -1));
	expect(summarized()).toBe(true);
	const after = last === undefined ? [] : texts(last);

	expect(after[0]).toContain(`Objective: ${OBJECTIVE}`);
	expect(after[0]).not.toContain("The run has started");
	expect(after[1]).toContain("stock summary of the walk");
	await t.stop();
}, 60_000);
