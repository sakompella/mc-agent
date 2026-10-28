import { expect, test } from "bun:test";
import { calculateCost, type Model, type Usage } from "@earendil-works/pi-ai";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { listPrice } from "../src/models/prices.ts";

const GPT_MODELS = ["gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna", "gpt-6-astra"];

const costOf = (model: string, usage: Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite">): Usage["cost"] => {
	const cost = listPrice(model);

	if (cost === undefined) throw new Error(`${model} has no list price`);

	const target: Model<"openai-responses"> = {
		id: model,
		name: model,
		provider: "openai",
		api: "openai-responses",
		baseUrl: "http://localhost",
		reasoning: true,
		input: ["text"],
		cost,
		contextWindow: 922_000,
		maxTokens: 128_000,
	};

	return calculateCost(target, { ...usage, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
};

test("a GPT request of more than 272k input tokens is billed whole at double input and cache rates and 1.5x output; at 272k it is not", () => {
	hegel.test((tc) => {
		const model = tc.draw(gs.sampledFrom(GPT_MODELS));
		const cacheRead = tc.draw(gs.integers({ minValue: 0, maxValue: 300_000 }));
		const cacheWrite = tc.draw(gs.integers({ minValue: 0, maxValue: 300_000 }));
		const output = tc.draw(gs.integers({ minValue: 0, maxValue: 128_000 }));
		const input = 272_000 - cacheRead - cacheWrite;

		if (input < 0) return;

		const atLimit = costOf(model, { input, output, cacheRead, cacheWrite });
		const past = costOf(model, { input: input + 1, output, cacheRead, cacheWrite });
		const single = costOf(model, { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 });

		expect(past.output).toBeCloseTo(atLimit.output * 1.5, 9);
		expect(past.cacheRead).toBeCloseTo(atLimit.cacheRead * 2, 9);
		expect(past.cacheWrite).toBeCloseTo(atLimit.cacheWrite * 2, 9);
		expect(past.input).toBeCloseTo((input + 1) * single.input * 2, 9);
	});
});

test("gpt-6.1-sol bills 100k fresh input, 1k output and 10k cache written at $2 and $10 and $2.50 per million tokens", () => {
	expect(costOf("gpt-6.1-sol", { input: 100_000, output: 1_000, cacheRead: 0, cacheWrite: 10_000 }).total).toBeCloseTo(0.2 + 0.01 + 0.025, 9);
});
