import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { createProvider, type Provider } from "@earendil-works/pi-ai";
import { NO_PRICE, type Price } from "./prices.ts";

const CLAUDE_PROVIDER = "claude";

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
 * The endpoint as a pi-ai provider, with `modelId` among its models when it is not a built-in one, each model at the price `priceOf` gives it and with `headers` on its requests.
 * `modelId` takes `input`; the others take text and images.
 */
export function claudeProvider(
	endpoint: ClaudeEndpoint,
	modelId?: string,
	priceOf: (model: string) => Price = () => NO_PRICE,
	headers: Record<string, string> = {},
	input: ("text" | "image")[] = ["text", "image"],
): Provider {
	const models = modelId === undefined || CLAUDE_MODELS.some(({ id }) => id === modelId) ? CLAUDE_MODELS : [...CLAUDE_MODELS, { id: modelId, name: modelId }];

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
			input: id === modelId ? input : ["text", "image"],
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
