import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { Value } from "typebox/value";
import { AiConfig, configuredAiOptions } from "../src/ai-config.ts";
import { compactionFor, reportingSummaries, type SummaryCall } from "../src/compaction.ts";
import cerebrasSpec from "../../liveeval/specs/t13-cerebras-qwen.json";
import kimiSpec from "../../liveeval/specs/t13-cerebras-kimi.json";

/** The context sizes at which pi-durable compacts: in the background above the first, blocking the turn above the second. */
const thresholds = (maxInput: number) => {
	const policy = compactionFor(maxInput);
	const blocking = maxInput - policy.reserveTokens;

	return { policy, background: blocking - policy.backgroundTokens, blocking };
};

test("for any input limit, compaction starts below the blocking threshold, which leaves the reserve free, and keeps less than it starts at", () => {
	hegel.test((tc) => {
		const maxInput = tc.draw(gs.integers({ minValue: 1_000, maxValue: 4_000_000 }));
		const { policy, background, blocking } = thresholds(maxInput);

		expect(background).toBeGreaterThan(0);
		expect(background).toBeLessThan(blocking);
		expect(blocking + policy.reserveTokens).toBeLessThanOrEqual(maxInput);
		expect(policy.keepRecentTokens).toBeLessThan(background);
	});
});

test("for any input limit, compaction starts at 500k tokens, 80% of the limit or a tenth of it below the blocking threshold, whichever is lowest, and keeps at least 8k where the limit allows", () => {
	hegel.test((tc) => {
		const maxInput = tc.draw(gs.integers({ minValue: 1_000, maxValue: 4_000_000 }));
		const { policy, background, blocking } = thresholds(maxInput);

		expect(background).toBe(Math.min(500_000, Math.floor(maxInput * 0.8), blocking - Math.floor(maxInput * 0.1)));
		expect(policy.keepRecentTokens).toBeGreaterThanOrEqual(Math.min(8_000, Math.floor(maxInput * 0.15)));
		expect(policy.reserveTokens).toBeGreaterThanOrEqual(Math.min(16_384, Math.floor(maxInput * 0.25)));
	});
});

test("a 65k window blocks with room for a 12k answer and keeps 8k, and a 256k window starts its compactions near 200k", () => {
	const small = thresholds(65_536);
	const large = thresholds(262_144);

	expect(small).toMatchObject({ background: 42_599, blocking: 49_152, policy: { keepRecentTokens: 8_000 } });
	expect(65_536 - small.blocking - 4_096).toBeGreaterThanOrEqual(12_288);
	expect(large).toMatchObject({ background: 196_609, blocking: 222_823, policy: { keepRecentTokens: 10_485 } });
	expect(compactionFor(1_000_000)).toMatchObject({ reserveTokens: 128_000, keepRecentTokens: 40_000, backgroundTokens: 372_000 });
});

test("a spec's compaction thresholds replace those it names and leave the others as the model's", () => {
	hegel.test((tc) => {
		const maxInput = tc.draw(gs.integers({ minValue: 100_000, maxValue: 4_000_000 }));
		const start = tc.draw(gs.integers({ minValue: 1_000, maxValue: 50_000 }));
		const policy = compactionFor(maxInput, { background_start_tokens: start });
		const own = compactionFor(maxInput);

		expect(maxInput - policy.reserveTokens - policy.backgroundTokens).toBe(start);
		expect([policy.reserveTokens, policy.keepRecentTokens]).toEqual([own.reserveTokens, own.keepRecentTokens]);
		expect(compactionFor(maxInput, { reserve_tokens: 5_000, keep_recent_tokens: 500 })).toMatchObject({ reserveTokens: 5_000, keepRecentTokens: 500 });
	});
});

test("the models with a 1M window start compacting at 500k and block below their input limit, whichever route they are on", () => {
	const raw = Value.Parse(AiConfig, {
		aliases: {
			sol: { route: "openai", model: "gpt-6.1-sol" },
			terra: { route: "openai", model: "gpt-6.1-terra" },
			opus: { route: "anthropic", model: "claude-opus-5-5" },
			sonnet: { route: "anthropic", model: "claude-sonnet-5-5" },
			other: { route: "openai", model: "gpt-unlisted" },
		},
	});

	const ai = configuredAiOptions(raw, "/unused", () => fetch, {
		OPENAI_BASE_URL: "http://localhost",
		OPENAI_API_KEY: "fake",
		OPENAI_PRICE_ZERO: "1",
		ANTHROPIC_BASE_URL: "http://localhost",
		ANTHROPIC_API_KEY: "fake",
		ANTHROPIC_PRICE_ZERO: "1",
	});

	const at = (name: string) => thresholds(ai.aliases[name]?.target.contextWindow ?? 0);

	for (const name of ["sol", "terra", "opus", "sonnet"]) expect(at(name).background).toBe(500_000);
	expect(at("sol").blocking).toBeLessThan(922_000);
	expect(at("terra").blocking).toBeLessThan(922_000);
	expect(at("other").background).toBe(150_000);
});

test("the Cerebras spec's compaction blocks with room for a 16k answer, and a summary of all it blocks at fits Qwen's shared window", () => {
	const ai = configuredAiOptions(Value.Parse(AiConfig, cerebrasSpec.agent.ai_config), "/unused", () => fetch, { CEREBRAS_BASE_URL: "http://localhost", CEREBRAS_API_KEY: "fake" });
	const window = ai.aliases.main?.target.contextWindow ?? 0;
	const policy = compactionFor(window, cerebrasSpec.agent.compaction);
	const blocking = window - policy.reserveTokens;
	const summaryAnswer = Math.floor(0.8 * policy.reserveTokens);

	expect(window).toBe(65_536);
	expect(window - blocking - 4_096).toBeGreaterThanOrEqual(16_384);
	expect(blocking + summaryAnswer).toBeLessThanOrEqual(window);
	expect(policy.backgroundTokens).toBeGreaterThan(policy.keepRecentTokens);
});

test("the Kimi spec starts on the Cerebras route, takes images, and compacts well below its window, so a request and its answer fit the trial's 50,000 uncached tokens a minute", () => {
	const ai = configuredAiOptions(Value.Parse(AiConfig, kimiSpec.agent.ai_config), "/unused", () => fetch, {
		CEREBRAS_BASE_URL: "http://localhost",
		CEREBRAS_API_KEY: "fake",
		ANTHROPIC_BASE_URL: "http://localhost",
		ANTHROPIC_API_KEY: "fake",
		TYPESAFEAI_BASE_URL: "http://localhost",
		TYPESAFEAI_API_KEY: "fake",
	});

	const target = ai.aliases.main?.target;
	const policy = compactionFor(target?.contextWindow ?? 0, kimiSpec.agent.compaction);
	const blocking = (target?.contextWindow ?? 0) - policy.reserveTokens;

	expect(target?.input).toContain("image");
	expect(target?.cost.input).toBe(0);
	expect(blocking).toBeGreaterThan(policy.backgroundTokens);
	expect(target?.contextWindow).toBe(262_144);
	const answer = ai.aliases.main?.kind === "llm" ? ai.aliases.main.target.maxTokens : Infinity;

	expect(blocking + answer).toBeLessThanOrEqual(50_000);
});

test("a summary request through the reporting models is reported with its reply, and a streamed turn is not", async () => {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "m" }] });
	const models = createModels();
	const reported: SummaryCall[] = [];

	faux.setResponses([fauxAssistantMessage(fauxText("summary")), fauxAssistantMessage(fauxText("turn"))]);
	models.setProvider(faux.provider);
	const watched = reportingSummaries(models, async (call) => void reported.push(call));
	const model = watched.getModel("faux", "m");

	if (model === undefined) throw new Error("no model");
	const context = { messages: [{ role: "user" as const, content: "go", timestamp: 0 }] };
	const summary = await watched.completeSimple(model, context);

	await watched.streamSimple(model, context).result();
	expect(reported.map((call) => call.message)).toEqual([summary]);
	expect(reported[0]?.end.getTime()).toBeGreaterThanOrEqual(reported[0]?.start.getTime() ?? Number.POSITIVE_INFINITY);
});
