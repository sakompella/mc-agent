import { createModels, createProvider, type Model } from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { Type, type Static } from "typebox";
import { claudeProvider } from "../../agent-ts/src/claude.ts";
import { deciderProvider } from "../../agent-ts/src/policy/decider.ts";
import type { AiOptions, ModelAlias } from "./ai.ts";

export const AiConfig = Type.Object({ aliases: Type.Record(Type.String(), Type.Object({ route: Type.Union([Type.Literal("claude"), Type.Literal("gpt"), Type.Literal("openrouter-decider")]), model: Type.String({ minLength: 1 }) }, { additionalProperties: false })), spendUsd: Type.Optional(Type.Number({ minimum: 0 })), callsPerRun: Type.Optional(Type.Integer({ minimum: 1, maximum: 4 })), callsPerExecution: Type.Optional(Type.Integer({ minimum: 1, maximum: 2 })) }, { additionalProperties: false });

/** The run's AI limits, as the manifest records them: the configured ones, or the broker's defaults. */
export const aiLimits = (raw: Static<typeof AiConfig> | undefined) => ({ spendUsd: raw?.spendUsd ?? 5, modelCallsInFlight: raw?.callsPerRun ?? 4, modelCallsInFlightPerExecution: raw?.callsPerExecution ?? 2 });

export const configuredAiOptions = (raw: Static<typeof AiConfig>, records: string, env: NodeJS.ProcessEnv = process.env): Omit<AiOptions, "images"> => {
	const required = (name: string): string => {
		const value = env[name];

		if (!value) throw new Error(`AI route requires ${name}`);

		return value;
	};

	const models = createModels();
	const aliases: Record<string, ModelAlias> = {};

	for (const [name, alias] of Object.entries(raw.aliases)) {
		if (alias.route === "claude") {
			const provider = claudeProvider({ baseUrl: required("ANTHROPIC_BASE_URL"), apiKey: required("ANTHROPIC_API_KEY") }, undefined, alias.model);
			models.setProvider(provider);
			const target = provider.getModels().find((model) => model.id === alias.model);

			if (target === undefined) throw new Error("Claude alias model is missing");
			aliases[name] = { ...alias, kind: "llm", paid: false, target };
		} else if (alias.route === "gpt") {
			const baseUrl = required("OPENAI_BASE_URL");
			const apiKey = required("OPENAI_API_KEY");
			const target: Model<"openai-responses"> = { id: alias.model, name: alias.model, provider: "gpt", api: "openai-responses", baseUrl, reasoning: true, input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 32768 };
			const previous = models.getModels("gpt");
			models.setProvider(createProvider({ id: "gpt", models: [...previous, target], auth: { apiKey: { name: "endpoint key", resolve: async () => ({ auth: { apiKey } }) } }, api: openAIResponsesApi() }));
			aliases[name] = { ...alias, kind: "llm", paid: false, target };
		} else {
			const provider = deciderProvider({ baseUrl: env.OPENROUTER_BASE_URL, apiKey: () => required("OPENROUTER_API_KEY") });
			models.setProvider(provider);
			const target = models.getModelOfType("classifier", provider.id, alias.model);

			if (target === undefined) throw new Error("unknown decision model in AI config");
			aliases[name] = { ...alias, kind: "decision", paid: true, target };
		}
	}

	return { aliases, models, records, secrets: [env.ANTHROPIC_API_KEY, env.OPENAI_API_KEY, env.OPENROUTER_API_KEY].filter((key): key is string => Boolean(key)), spendUsd: raw.spendUsd, callsPerRun: raw.callsPerRun, callsPerExecution: raw.callsPerExecution };
};
