import { createModels, createProvider, type Model, type Provider } from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { Type, type Static } from "typebox";
import { claudeProvider } from "./models/claude.ts";
import { deciderProvider } from "./models/decider.ts";
import { AI_LIMITS, type AiOptions, type ModelAlias } from "./ai.ts";
import { NO_CALL_DEADLINE_MS, type RateLimits } from "./rate-limits.ts";

export const AiConfig = Type.Object({ aliases: Type.Record(Type.String(), Type.Object({ route: Type.Union([Type.Literal("claude"), Type.Literal("gpt"), Type.Literal("openrouter-decider")]), model: Type.String({ minLength: 1 }) }, { additionalProperties: false })), spendUsd: Type.Optional(Type.Number({ minimum: 0 })), callsPerRun: Type.Optional(Type.Integer({ minimum: 1, maximum: AI_LIMITS.callsPerRun })), callsPerExecution: Type.Optional(Type.Integer({ minimum: 1, maximum: AI_LIMITS.callsPerExecution })) }, { additionalProperties: false });

/** The run's AI limits, as the manifest records them: the configured ones, or the broker's defaults. */
export const aiLimits = (raw: Static<typeof AiConfig> | undefined) => ({ spendUsd: raw?.spendUsd ?? AI_LIMITS.spendUsd, modelCallsInFlight: raw?.callsPerRun ?? AI_LIMITS.callsPerRun, modelCallsInFlightPerExecution: raw?.callsPerExecution ?? AI_LIMITS.callsPerExecution });

/**
 * `provider` with `send` as the fetch of each request that brings none: the main loop's, since pi-durable passes no fetch. `send` limits
 * each attempt, so the client's own deadline is out of the way. The broker's calls bring their own fetch and deadline.
 */
const sendingBy = (provider: Provider, send: typeof globalThis.fetch): Provider => ({
	...provider,
	streamSimple: (model, context, options) => provider.streamSimple(model, context, options?.fetch === undefined ? { ...options, fetch: send, timeoutMs: NO_CALL_DEADLINE_MS } : options),
});

/** The service the main loop's model calls are waited out as, in `rate-limits.jsonl`. */
const MAIN_LOOP_SERVICE = "main-loop";

/** Each main-loop attempt has ten minutes for headers, then ten minutes to finish the body. */
const MAIN_LOOP_ATTEMPT_MS = 600_000;

export const configuredAiOptions = (raw: Static<typeof AiConfig>, records: string, fetchAs: RateLimits["fetchAs"], env: NodeJS.ProcessEnv = process.env, mainLoopAttemptMs = MAIN_LOOP_ATTEMPT_MS): Omit<AiOptions, "images"> => {
	const required = (name: string): string => {
		const value = env[name];

		if (!value) throw new Error(`AI route requires ${name}`);

		return value;
	};

	const models = createModels();
	const mainLoop = fetchAs(MAIN_LOOP_SERVICE, { attemptMs: mainLoopAttemptMs });
	const aliases: Record<string, ModelAlias> = {};

	for (const [name, alias] of Object.entries(raw.aliases)) {
		if (alias.route === "claude") {
			const provider = claudeProvider({ baseUrl: required("ANTHROPIC_BASE_URL"), apiKey: required("ANTHROPIC_API_KEY") }, alias.model);
			models.setProvider(sendingBy(provider, mainLoop));
			const target = provider.getModels().find((model) => model.id === alias.model);

			if (target === undefined) throw new Error("Claude alias model is missing");
			aliases[name] = { ...alias, kind: "llm", paid: false, target };
		} else if (alias.route === "gpt") {
			const baseUrl = required("OPENAI_BASE_URL");
			const apiKey = required("OPENAI_API_KEY");
			const target: Model<"openai-responses"> = { id: alias.model, name: alias.model, provider: "gpt", api: "openai-responses", baseUrl, reasoning: true, input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 32768 };
			const previous = models.getModels("gpt");
			models.setProvider(sendingBy(createProvider({ id: "gpt", models: [...previous, target], auth: { apiKey: { name: "endpoint key", resolve: async () => ({ auth: { apiKey } }) } }, api: openAIResponsesApi() }), mainLoop));
			aliases[name] = { ...alias, kind: "llm", paid: false, target };
		} else {
			const provider = deciderProvider({ baseUrl: env.OPENROUTER_BASE_URL, apiKey: () => required("OPENROUTER_API_KEY") });
			models.setProvider(provider);
			const target = models.getModelOfType("classifier", provider.id, alias.model);

			if (target === undefined) throw new Error("unknown decision model in AI config");
			aliases[name] = { ...alias, kind: "decision", paid: true, target };
		}
	}

	return { aliases, models, records, fetchAs, secrets: [env.ANTHROPIC_API_KEY, env.OPENAI_API_KEY, env.OPENROUTER_API_KEY].filter((key): key is string => Boolean(key)), spendUsd: raw.spendUsd, callsPerRun: raw.callsPerRun, callsPerExecution: raw.callsPerExecution };
};
