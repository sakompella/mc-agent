import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { createProvider, type Provider, type ProviderStreams } from "@earendil-works/pi-ai";
import { Result, TaggedError } from "better-result";
import { inModelCall, type Trace, tracedFetch } from "./trace.ts";

export const CLAUDE_PROVIDER = "claude";

export class MissingEndpoint extends TaggedError("MissingEndpoint")<{ message: string }> {}

/** The Anthropic-compatible endpoint every Claude call goes through. The key stays inside closures and never reaches a log. */
export type ClaudeEndpoint = { baseUrl: string; apiKey: string };

/** The endpoint from `ANTHROPIC_BASE_URL` and `ANTHROPIC_API_KEY`. An empty value counts as missing. */
export function claudeEndpoint(env: Record<string, string | undefined> = process.env): Result<ClaudeEndpoint, MissingEndpoint> {
	const given = (name: string): string => env[name] ?? "";
	const missing = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY"].filter((name) => given(name) === "");

	if (missing.length > 0) return Result.err(new MissingEndpoint({ message: `${missing.join(" and ")} must be set in the repo root .env` }));

	return Result.ok({ baseUrl: given("ANTHROPIC_BASE_URL"), apiKey: given("ANTHROPIC_API_KEY") });
}

type Effort = "low" | "medium" | "high";

/** How a model thinks. Sonnet 5.5 rejects `disabled`; Haiku 5.5 accepts it and rejects `between_tools`. */
export type Thinking = { kind: "adaptive"; effort: Effort; display?: "summarized" } | { kind: "disabled" };

export type ModelSpec = { id: string; thinking: Thinking; maxTokens: number };

export const SONNET_MEDIUM: ModelSpec = { id: "claude-sonnet-5-5", thinking: { kind: "adaptive", effort: "medium", display: "summarized" }, maxTokens: 4096 };

/** The mind by default: Opus 5.5, adaptive thinking at medium effort (ADR-0021). */
export const OPUS_MEDIUM: ModelSpec = { id: "claude-opus-5-5", thinking: { kind: "adaptive", effort: "medium", display: "summarized" }, maxTokens: 4096 };

/** The GUI controller: Sonnet 5.5, adaptive thinking, low effort. */
export const SONNET_LOW: ModelSpec = { id: "claude-sonnet-5-5", thinking: { kind: "adaptive", effort: "low" }, maxTokens: 1024 };

export const HAIKU_5_5: ModelSpec = { id: "claude-haiku-5-5", thinking: { kind: "disabled" }, maxTokens: 1024 };

/** Careful movement's other model: Haiku 5.5, adaptive thinking at medium effort (ADR-0021). */
export const HAIKU_MEDIUM: ModelSpec = { id: "claude-haiku-5-5", thinking: { kind: "adaptive", effort: "medium" }, maxTokens: 4096 };

type ThinkingFields = { thinking: { type: string; display?: string }; output_config?: { effort: Effort } };

/** The request fields for a thinking setting. Omitting them is not "off": Haiku 5.5 then thinks by default. */
export function thinkingFields(thinking: Thinking): ThinkingFields {
	if (thinking.kind === "disabled") return { thinking: { type: "disabled" } };

	const fields: ThinkingFields = { thinking: { type: "adaptive" }, output_config: { effort: thinking.effort } };

	if (thinking.display !== undefined) fields.thinking.display = thinking.display;

	return fields;
}

/** The built-in mind models. Other ids use the same image support and context limits. */
const CLAUDE_MODELS = [
	{ id: SONNET_MEDIUM.id, name: "Claude Sonnet 5.5" },
	{ id: OPUS_MEDIUM.id, name: "Claude Opus 5.5" },
] as const;

/** The streams with every request sent by `send` as a call of `service`, which the trace names it under. */
const tracedStreams = (api: ProviderStreams, trace: Trace, service: string, send: typeof globalThis.fetch): ProviderStreams => ({
	...api,
	stream: (model, context, options) => inModelCall(trace, service, null, () => api.stream(model, context, { ...options, fetch: send })),
	streamSimple: (model, context, options) => inModelCall(trace, service, null, () => api.streamSimple(model, context, { ...options, fetch: send })),
});

/**
 * The endpoint as a pi-ai provider, including a run's chosen mind model. With a trace, every request is a `mind` call, sent through `send`:
 * by default `tracedFetch(trace)`, and a run passes that wrapped in its rate-limit waits.
 */
export function claudeProvider(endpoint: ClaudeEndpoint, trace?: Trace, mindModelId?: string, send?: typeof globalThis.fetch): Provider {
	const models = mindModelId === undefined || CLAUDE_MODELS.some(({ id }) => id === mindModelId) ? CLAUDE_MODELS : [...CLAUDE_MODELS, { id: mindModelId, name: mindModelId }];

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
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 128_000,
			thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
			// Without it pi-ai sends budget thinking (`type: enabled`); these models are meant to run adaptive at an effort level.
			compat: { forceAdaptiveThinking: true },
		})),
		api: trace === undefined ? anthropicMessagesApi() : tracedStreams(anthropicMessagesApi(), trace, "mind", send ?? tracedFetch(trace)),
	});
}
