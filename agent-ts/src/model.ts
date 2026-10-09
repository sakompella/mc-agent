import { homedir } from "node:os";
import { join } from "node:path";
import { type Api, createModels, createProvider, type Model, type Models, type ProviderStreams, type StreamOptions } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";

export const ENDPOINT_URL = "http://model-endpoint.example";
export const PROVIDER_ID = "claude";
const MODELS_FILE = join(homedir(), ".prime/agent/models.json");

type Effort = "low" | "medium" | "high";

/**
 * How the model thinks. Sonnet 5.5 rejects `disabled`, so its lowest setting is `between_tools`.
 * Haiku 5.5 accepts `disabled` but rejects `between_tools`.
 */
export type Thinking = { kind: "adaptive"; effort: Effort } | { kind: "between_tools"; effort: Effort } | { kind: "disabled" };

export type ModelSpec = {
	id: string;
	thinking: Thinking;
	maxTokens: number;
};

export const SONNET_5_5: ModelSpec = { id: "claude-sonnet-5-5", thinking: { kind: "adaptive", effort: "medium" }, maxTokens: 1024 };
export const HAIKU_5_5: ModelSpec = { id: "claude-haiku-5-5", thinking: { kind: "disabled" }, maxTokens: 1024 };
/** Sonnet 5.5 at its lowest thinking setting: the fastest setting that still scored best offline. */
export const SONNET_5_5_FAST: ModelSpec = { id: "claude-sonnet-5-5", thinking: { kind: "between_tools", effort: "low" }, maxTokens: 1024 };
export const MODEL_SPECS = { sonnet: SONNET_5_5, "sonnet-low": SONNET_5_5_FAST, haiku: HAIKU_5_5 } as const;
export type ModelName = keyof typeof MODEL_SPECS;

type ThinkingFields = { thinking?: { type: string }; output_config?: { effort: Effort } };

/** The request fields for a thinking setting. Omitting them is not "off": Haiku 5.5 then thinks by default. */
export function thinkingFields(thinking: Thinking): ThinkingFields {
	if (thinking.kind === "disabled") return { thinking: { type: "disabled" } };
	return { thinking: { type: thinking.kind }, output_config: { effort: thinking.effort } };
}

export function modelDefinition(spec: ModelSpec, baseUrl = ENDPOINT_URL): Model<"anthropic-messages"> {
	return {
		id: spec.id,
		name: spec.id,
		api: "anthropic-messages",
		provider: PROVIDER_ID,
		baseUrl,
		reasoning: spec.thinking.kind !== "disabled",
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: spec.maxTokens,
		// Keeps pi-ai from sending `thinking: disabled` itself. `withThinking` sets the field for every model.
		thinkingLevelMap: { off: null },
		compat: { forceAdaptiveThinking: true, supportsTemperature: false },
	};
}

/** pi-ai builds the thinking fields from its own levels. We replace them so `between_tools` and the exact effort reach the wire. */
function withThinking(streams: ProviderStreams, thinking: Thinking): ProviderStreams {
	const override = <O extends StreamOptions>(options?: O): O => ({
		...options,
		onPayload: async (payload: unknown, model: Model<Api>) => {
			const inner = (await options?.onPayload?.(payload, model)) ?? payload;
			const { thinking: _drop, output_config: _dropEffort, ...rest } = inner as Record<string, unknown>;
			return { ...rest, ...thinkingFields(thinking) };
		},
	}) as O;
	return {
		...streams,
		stream: (model, context, options) => streams.stream(model, context, override(options)),
		streamSimple: (model, context, options) => streams.streamSimple(model, context, override(options)),
	};
}

export function apiKeyFromModelsFile(): string {
	const key = process.env.MODEL_API_KEY;
	if (key) return key;
	const file = JSON.parse(require("node:fs").readFileSync(MODELS_FILE, "utf8")) as { providers: Record<string, { apiKey: string }> };
	return file.providers[PROVIDER_ID]!.apiKey;
}

/** pi-ai models for one spec on the endpoint. The key is held in a closure and never logged. */
export function createEndpointModels(spec: ModelSpec, apiKey: string, baseUrl = ENDPOINT_URL): { models: Models; ref: { provider: string; modelId: string } } {
	const provider = createProvider({
		id: PROVIDER_ID,
		name: "the endpoint (Claude)",
		baseUrl,
		auth: { apiKey: { name: "the endpoint key", resolve: async () => ({ auth: { apiKey } }) } },
		models: [modelDefinition(spec, baseUrl)],
		api: withThinking(anthropicMessagesApi(), spec.thinking),
	});
	const models = createModels();
	models.setProvider(provider);
	return { models, ref: { provider: PROVIDER_ID, modelId: spec.id } };
}
