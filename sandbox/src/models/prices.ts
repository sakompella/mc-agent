import type { Model } from "@earendil-works/pi-ai";

export type Price = Model<"anthropic-messages">["cost"];

/** The price on a route the machine sets to 0. */
export const ZERO_PRICE: Price = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** The rates of a request over `LONG_PROMPT_TOKENS` input tokens, which OpenAI bills whole at double the input and cache rates and 1.5x the output rate. */
const LONG_PROMPT_TOKENS = 272_000;

const withLongPromptTier = (price: Price): Price => ({
	...price,
	tiers: [
		{
			inputTokensAbove: LONG_PROMPT_TOKENS,
			input: price.input * 2,
			output: price.output * 1.5,
			cacheRead: price.cacheRead * 2,
			cacheWrite: price.cacheWrite * 2,
		},
	],
});

/**
 * List prices in USD per million tokens, as Anthropic's and OpenAI's pricing pages give them on 2026-10-28
 * (platform.claude.com/docs/en/about-claude/pricing and the model pages developers.openai.com/api/docs/models/gpt-6.1-sol, gpt-6.1-terra,
 * gpt-6-luna and gpt-6-astra). Haiku is priced at its rate for prompts up to 100K tokens and Claude cache writes at the 5-minute rate (pi-ai charges a write the route reports at 1-hour retention at twice the input rate); GPT
 * cache writes at the 30-minute rate. `claude-opus-5-5-long` is Opus 5.5 with the long context window; Anthropic publishes no separate rate
 * for it, so it takes Opus 5.5's. Each GPT page says a prompt of more than 272K input tokens is billed at 2x input and cache rates and 1.5x
 * output for the whole request, so those models carry that tier. Cerebras' Qwen 3.8 27B is priced as the endpoint's provider table
 * (`cerebras` in `~/.prime/agent/models.json`) gives it on 2026-11-15, with no cache rates.
 */
const LIST_PRICES = new Map<string, Price>([
	["claude-opus-5-5", { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }],
	["claude-opus-5-5-long", { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }],
	["claude-sonnet-5-5", { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }],
	["claude-haiku-5-5", { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }],
	["gpt-6.1-terra", withLongPromptTier({ input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 })],
	["gpt-6.1-sol", withLongPromptTier({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 })],
	["gpt-6-luna", withLongPromptTier({ input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 })],
	["gpt-6-astra", withLongPromptTier({ input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 })],
	["qwen-3.8-27b", { input: 0.99, output: 1.49, cacheRead: 0, cacheWrite: 0 }],
]);

export const listPrice = (model: string): Price | undefined => LIST_PRICES.get(model);
