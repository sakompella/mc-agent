import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Value } from "typebox/value";
import { AiConfig, configuredAiOptions } from "../src/ai-config.ts";
import { compactionFor } from "../src/compaction.ts";

/** The context sizes at which pi-durable compacts: in the background above the first, blocking the turn above the second. */
const thresholds = (contextWindow: number) => {
	const policy = compactionFor(contextWindow);
	const blocking = contextWindow - policy.reserveTokens;

	return { policy, background: blocking - policy.backgroundTokens, blocking };
};

test("for any window, compaction starts past half of it, before the blocking threshold, and keeps less than it starts at", () => {
	hegel.test((tc) => {
		const contextWindow = tc.draw(gs.integers({ minValue: 32_000, maxValue: 4_000_000 }));
		const { policy, background, blocking } = thresholds(contextWindow);

		expect(background).toBeGreaterThanOrEqual(contextWindow / 2);
		expect(background).toBeLessThan(blocking);
		expect(policy.keepRecentTokens).toBeLessThan(background);
	});
});

test("a 1M-token window keeps the thresholds the main loop was sized for", () => {
	expect(compactionFor(1_000_000)).toEqual({ enabled: true, reserveTokens: 64_000, keepRecentTokens: 40_000, backgroundTokens: 120_000 });
});

test("an OpenAI alias compacts at its model's window: a 200k-window model not at 20k, gpt-6.1-terra not before 500k", () => {
	const raw = Value.Parse(AiConfig, { aliases: { terra: { route: "openai", model: "gpt-6.1-terra" }, other: { route: "openai", model: "gpt-unlisted" } } });
	const ai = configuredAiOptions(raw, "/unused", () => fetch, { OPENAI_BASE_URL: "http://localhost", OPENAI_API_KEY: "fake", OPENAI_PRICE_ZERO: "1" });
	const windowOf = (name: string) => ai.aliases[name]?.target.contextWindow ?? 0;

	expect(windowOf("other")).toBe(200_000);
	expect(thresholds(windowOf("other")).background).toBeGreaterThan(20_000);
	expect(thresholds(windowOf("terra")).background).toBeGreaterThan(500_000);
});
