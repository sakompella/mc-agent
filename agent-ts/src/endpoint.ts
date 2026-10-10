import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { createProvider, type Provider } from "@earendil-works/pi-ai";
import { Result, TaggedError } from "better-result";

/** The endpoint of the Claude calls (ADR-0007). */
export const ENDPOINT_URL = "http://model-endpoint.example";

export const ENDPOINT_PROVIDER = "claude";

const MODELS_FILE = join(homedir(), ".prime/agent/models.json");

export class NoApiKey extends TaggedError("NoApiKey")<{ message: string }> {}

/** The endpoint's key: `MODEL_API_KEY`. It stays inside closures and never reaches a log. */
export function apiKeyFromModelsFile(): Result<string, NoApiKey> {
	const fromEnv = process.env.MODEL_API_KEY;

	if (fromEnv !== undefined && fromEnv !== "") return Result.ok(fromEnv);

	return Result.try(() => {
		const file: { providers: Record<string, { apiKey?: string }> } = JSON.parse(readFileSync(MODELS_FILE, "utf8"));

		return file.providers[ENDPOINT_PROVIDER]?.apiKey ?? "";
	}).match({
		ok: (key) => (key === "" ? Result.err(new NoApiKey({ message: `no apiKey for ${ENDPOINT_PROVIDER} in ${MODELS_FILE}` })) : Result.ok(key)),
		err: () => Result.err(new NoApiKey({ message: `cannot read ${MODELS_FILE}` })),
	});
}

type Effort = "low" | "medium" | "high";

/** How a model thinks. Sonnet 5.5 rejects `disabled`; Haiku 5.5 accepts it and rejects `between_tools`. */
export type Thinking = { kind: "adaptive"; effort: Effort; display?: "summarized" } | { kind: "disabled" };

export type ModelSpec = { id: string; thinking: Thinking; maxTokens: number };

export const SONNET_MEDIUM: ModelSpec = { id: "claude-sonnet-5-5", thinking: { kind: "adaptive", effort: "medium", display: "summarized" }, maxTokens: 4096 };

/** The GUI controller: Sonnet 5.5, adaptive thinking, low effort. */
export const SONNET_LOW: ModelSpec = { id: "claude-sonnet-5-5", thinking: { kind: "adaptive", effort: "low" }, maxTokens: 1024 };

export const HAIKU_5_5: ModelSpec = { id: "claude-haiku-5-5", thinking: { kind: "disabled" }, maxTokens: 1024 };

type ThinkingFields = { thinking: { type: string; display?: string }; output_config?: { effort: Effort } };

/** The request fields for a thinking setting. Omitting them is not "off": Haiku 5.5 then thinks by default. */
export function thinkingFields(thinking: Thinking): ThinkingFields {
	if (thinking.kind === "disabled") return { thinking: { type: "disabled" } };

	const fields: ThinkingFields = { thinking: { type: "adaptive" }, output_config: { effort: thinking.effort } };

	if (thinking.display !== undefined) fields.thinking.display = thinking.display;

	return fields;
}

/**
 * The endpoint as a pi-ai provider, so a pi-durable conversation can run on Sonnet 5.5 through it. The key is read when a request is made.
 * The model is the one the owner's models file lists: Sonnet 5.5, 1M context, images in.
 */
export function endpointProvider(apiKey: string): Provider {
	return createProvider({
		id: ENDPOINT_PROVIDER,
		name: "Claude through the endpoint",
		baseUrl: ENDPOINT_URL,
		auth: { apiKey: { name: "endpoint key", resolve: async () => ({ auth: { apiKey }, source: "models.json" }) } },
		models: [
			{
				id: "claude-sonnet-5-5",
				name: "Claude Sonnet 5.5",
				api: "anthropic-messages",
				provider: ENDPOINT_PROVIDER,
				baseUrl: ENDPOINT_URL,
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1_000_000,
				maxTokens: 128_000,
				thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
				// Without it pi-ai sends budget thinking (`type: enabled`); Sonnet 5.5 is meant to run adaptive at an effort level.
				compat: { forceAdaptiveThinking: true },
			},
		],
		api: anthropicMessagesApi(),
	});
}
