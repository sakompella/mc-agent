import type { Model } from "@earendil-works/pi-ai";

export type Price = Model<"anthropic-messages">["cost"];

/** The price on a route the machine sets to 0. */
export const ZERO_PRICE: Price = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/**
 * List prices in USD per million tokens, as Anthropic's and OpenAI's pricing pages give them on 2026-10-26
 * (platform.claude.com/docs/en/about-claude/pricing, developers.openai.com/api/docs/pricing). Haiku is priced at its rate for prompts up to
 * 100K tokens and Claude cache writes at the 5-minute rate. `claude-opus-5-5-long` is Opus 5.5 with the long context window; Anthropic publishes
 * no separate rate for it, so it takes Opus 5.5's.
 */
const LIST_PRICES = new Map<string, Price>([
	["claude-opus-5-5", { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }],
	["claude-opus-5-5-long", { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }],
	["claude-sonnet-5-5", { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }],
	["claude-haiku-5-5", { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }],
	["gpt-6.1-terra", { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 }],
	["gpt-6.1-sol", { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 }],
	["gpt-6-luna", { input: 0.2, output: 1, cacheRead: 0.02, cacheWrite: 0 }],
	["gpt-6-astra", { input: 10, output: 50, cacheRead: 1, cacheWrite: 0 }],
]);

export const listPrice = (model: string): Price | undefined => LIST_PRICES.get(model);
