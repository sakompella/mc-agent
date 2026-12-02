import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { createProvider, type Api, type Model, type Provider } from "@earendil-works/pi-ai";
import { NO_PRICE, type Price } from "./prices.ts";

export const CLAUDE_PROVIDER = "claude";

/** The Anthropic-compatible endpoint every Claude call goes through. The key stays inside closures and never reaches a log. */
type ClaudeEndpoint = { baseUrl: string; apiKey: string };

type Effort = "low" | "medium" | "high";

/** How a model thinks. Sonnet 5.5 rejects `disabled`; Haiku 5.5 accepts it and rejects `between_tools`. */
type Thinking = { kind: "adaptive"; effort: Effort; display?: "summarized" } | { kind: "disabled" };

type ModelSpec = { id: string; thinking: Thinking; maxTokens: number };

const SONNET_MEDIUM: ModelSpec = { id: "claude-sonnet-5-5", thinking: { kind: "adaptive", effort: "medium", display: "summarized" }, maxTokens: 4096 };

/** Opus 5.5 with adaptive thinking at medium effort (ADR-0016). */
const OPUS_MEDIUM: ModelSpec = { id: "claude-opus-5-5", thinking: { kind: "adaptive", effort: "medium", display: "summarized" }, maxTokens: 4096 };

/** The built-in models. Other ids use the same context limits. */
const CLAUDE_MODELS = [
	{ id: SONNET_MEDIUM.id, name: "Claude Sonnet 5.5" },
	{ id: OPUS_MEDIUM.id, name: "Claude Opus 5.5" },
	{ id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
] as const;

/**
 * The endpoint as a pi-ai provider: the built-in models and every model of `inputs`, each taking the input `inputs` gives it (text and images if
 * none), at the price `priceOf` gives it, and with `headers` on its requests.
 */
export function claudeProvider(
	endpoint: ClaudeEndpoint,
	inputs: ReadonlyMap<string, Model<Api>["input"]> = new Map(),
	priceOf: (model: string) => Price = () => NO_PRICE,
	headers: Record<string, string> = {},
): Provider {
	const models = [
		...CLAUDE_MODELS,
		...inputs
			.keys()
			.filter((id) => !CLAUDE_MODELS.some((model) => model.id === id))
			.map((id) => ({ id, name: id })),
	];

	return createProvider({
		id: CLAUDE_PROVIDER,
		name: "Claude",
		baseUrl: endpoint.baseUrl,
		auth: { apiKey: { name: "Anthropic API key", resolve: async () => ({ auth: { apiKey: endpoint.apiKey }, source: "ANTHROPIC_API_KEY" }) } },
		models: models.map(({ id, name }) => ({
			id,
			name,
			api: "anthropic-messages",
			provider: CLAUDE_PROVIDER,
			baseUrl: endpoint.baseUrl,
			reasoning: true,
			input: inputs.get(id) ?? ["text", "image"],
			cost: priceOf(id),
			headers,
			contextWindow: 1_000_000,
			maxTokens: 128_000,
			thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
			// Without it pi-ai sends budget thinking (`type: enabled`); these models are meant to run adaptive at an effort level.
			compat: { forceAdaptiveThinking: true },
		})),
		api: anthropicMessagesApi(),
	});
}
