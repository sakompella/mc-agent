import { createModels, createProvider, type Model, type Provider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import defaults from "../ai-defaults.json";
import { claudeProvider } from "./models/claude.ts";
import { deciderProvider } from "./models/decider.ts";
import { ZERO_PRICE, listPrice, type Price } from "./models/prices.ts";
import { AI_LIMITS, type AiOptions, type ModelAlias } from "./ai.ts";
import { NO_CALL_DEADLINE_MS, type RateLimits } from "./rate-limits.ts";
import { createRunSpend, meteredBy, type RunSpend } from "./spend.ts";

/** The APIs an alias can name: Anthropic Messages for Claude, OpenAI Responses for GPT, OpenAI Chat Completions for Cerebras, and the TypeSafe decisions request for `ai.decide`. */
const Route = Type.Union([Type.Literal("anthropic"), Type.Literal("openai"), Type.Literal("cerebras"), Type.Literal("typesafeai")]);

type Route = Static<typeof Route>;

/** A route's endpoint is the pair `<prefix>_BASE_URL` and `<prefix>_API_KEY` of the host environment. */
const ENV_PREFIX = { anthropic: "ANTHROPIC", openai: "OPENAI", cerebras: "CEREBRAS", typesafeai: "TYPESAFEAI" } as const satisfies Record<Route, string>;

export const AiConfig = Type.Object(
	{
		aliases: Type.Record(
			Type.String(),
			Type.Object(
				{ route: Route, model: Type.String({ minLength: 1 }), effort: Type.Optional(Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high")])) },
				{ additionalProperties: false },
			),
		),
		spendUsd: Type.Optional(Type.Number({ minimum: 0 })),
		callsPerRun: Type.Optional(Type.Integer({ minimum: 1, maximum: AI_LIMITS.callsPerRun })),
		callsPerExecution: Type.Optional(Type.Integer({ minimum: 1, maximum: AI_LIMITS.callsPerExecution })),
	},
	{ additionalProperties: false },
);

export type AiConfig = Static<typeof AiConfig>;

export const isAiConfig = (value: unknown): value is AiConfig => Value.Check(AiConfig, value);

/** The AI configuration of a run given none: `sandbox/ai-defaults.json`, the main loop's alias `main` on the Anthropic route. */
export const DEFAULT_AI_CONFIG: AiConfig = Value.Parse(AiConfig, defaults);

/** The run's AI limits, as the manifest records them: the configured ones, or the broker's defaults. */
export const aiLimits = (raw: Static<typeof AiConfig> | undefined) => ({
	spendUsd: raw?.spendUsd ?? AI_LIMITS.spendUsd,
	modelCallsInFlight: raw?.callsPerRun ?? AI_LIMITS.callsPerRun,
	modelCallsInFlightPerExecution: raw?.callsPerExecution ?? AI_LIMITS.callsPerExecution,
});

/**
 * `provider` with `send` as the fetch of each request that brings none: the main loop's, since pi-durable passes no fetch. `send` limits
 * each attempt, so the client's own deadline is out of the way. The broker's calls bring their own fetch and deadline.
 */
const sendingBy = (provider: Provider, send: typeof globalThis.fetch): Provider => ({
	...provider,
	streamSimple: (model, context, options) => provider.streamSimple(model, context, options?.fetch === undefined ? { ...options, fetch: send, timeoutMs: NO_CALL_DEADLINE_MS } : options),
});

/**
 * The most input tokens and the longest answer of each GPT model, as OpenAI's model pages give them on 2026-10-28
 * (developers.openai.com/api/docs/models/MODEL): a 1,050,000-token window, of which 922,000 may be input. A model's `contextWindow` is what
 * pi-durable compacts against, so it is set to `maxInput`. A model not listed gets 200k, so its conversation compacts early rather than overflows.
 */
const OPENAI_LIMITS = new Map<string, { maxInput: number; maxTokens: number }>([
	["gpt-6.1-terra", { maxInput: 922_000, maxTokens: 128_000 }],
	["gpt-6.1-sol", { maxInput: 922_000, maxTokens: 128_000 }],
	["gpt-6-luna", { maxInput: 922_000, maxTokens: 128_000 }],
	["gpt-6-astra", { maxInput: 922_000, maxTokens: 128_000 }],
]);

const UNLISTED_OPENAI_LIMITS = { maxInput: 200_000, maxTokens: 32_768 };

/**
 * The Cerebras models, as the endpoint's provider table (`cerebras` in `~/.prime/agent/models.json`) describes them on 2026-11-15. Qwen 3.8 27B has a 65,536-token window that
 * its input and answer share; pi-ai holds each request's answer to the window less the input's estimate and 4,096 tokens. The compat flags
 * and the `X-Client-Agent` header are that table's: session affinity headers, and no `store` field or `developer` role.
 */
const CEREBRAS_MODELS = new Map<string, Pick<Model<"openai-completions">, "name" | "input" | "contextWindow" | "maxTokens" | "thinkingLevelMap" | "compat" | "headers">>([
	[
		"qwen-3.8-27b",
		{
			name: "Qwen 3.8 27B (Cerebras)",
			input: ["text", "image"],
			contextWindow: 65_536,
			maxTokens: 32_768,
			thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
			compat: { sendSessionAffinityHeaders: true, supportsStore: false, supportsDeveloperRole: false },
			headers: { "X-Client-Agent": "prime-agent" },
		},
	],
]);

/**
 * The most bytes a request body may have on each route: Anthropic's documented 32 MB for a Messages request, OpenAI's 50 MB for a request's
 * images, and 1 MB on Cerebras, under the 1.33 to 1.5 MB of a request with eleven frames that the Cerebras endpoint refused with 413 on
 * 2026-11-15. A route not listed gets 1 MB too. The main loop's image window keeps its requests under the main model's route's limit (`imageBytesFor`).
 */
const REQUEST_BYTES = new Map<string, number>([
	["anthropic", 32_000_000],
	["openai", 50_000_000],
	["cerebras", 1_000_000],
]);

export const requestBytesOf = (route: string): number => REQUEST_BYTES.get(route) ?? 1_000_000;

/** The service the main loop's model calls are waited out as, in `rate-limits.jsonl`. */
const MAIN_LOOP_SERVICE = "main-loop";

/** Each main-loop attempt has ten minutes for headers, then ten minutes to finish the body. */
const MAIN_LOOP_ATTEMPT_MS = 600_000;

/**
 * The aliases of `raw` as model targets. The Anthropic, OpenAI and Cerebras endpoints are read here, so a run whose table names one without it does
 * not start; the TypeSafe endpoint is read at each call, so the default table runs without it and only `ai.decide` fails.
 *
 * Every route is paid unless the machine declares it zero-priced with `<prefix>_PRICE_ZERO=1`. A paid Claude or GPT model is priced at its list price
 * and a paid route whose model has none does not start; a zero-priced route's models cost 0, so its calls never count against the spend cap.
 * Every call of a paid route, the main loop's, its summaries', its forks' and the SDK's, counts against `spend`, the run's whole spend cap.
 */
export const configuredAiOptions = (
	raw: Static<typeof AiConfig>,
	records: string,
	fetchAs: RateLimits["fetchAs"],
	env: NodeJS.ProcessEnv = process.env,
	mainLoopAttemptMs = MAIN_LOOP_ATTEMPT_MS,
	spend: RunSpend = createRunSpend(Infinity),
): Omit<AiOptions, "images"> => {
	const endpoint = (route: Route) => {
		const required = (name: string): string => {
			const value = env[name];

			if (!value) throw new Error(`the ${route} route requires ${name}`);

			return value;
		};

		return { baseUrl: required(`${ENV_PREFIX[route]}_BASE_URL`), apiKey: required(`${ENV_PREFIX[route]}_API_KEY`) };
	};

	const isPriceZero = (route: Route): boolean => env[`${ENV_PREFIX[route]}_PRICE_ZERO`] === "1";

	const price = (route: Route, model: string): Price => {
		if (isPriceZero(route)) return ZERO_PRICE;
		const listed = listPrice(model);

		if (listed === undefined) throw new Error(`the ${route} route is paid and ${model} has no list price`);

		return listed;
	};

	const counted = (provider: Provider, paid: boolean): Provider => (paid ? meteredBy(provider, spend) : provider);

	const models = createModels();
	const mainLoop = fetchAs(MAIN_LOOP_SERVICE, { attemptMs: mainLoopAttemptMs });
	const aliases: Record<string, ModelAlias> = {};

	for (const [name, alias] of Object.entries(raw.aliases)) {
		const paid = !isPriceZero(alias.route);

		if (alias.route === "anthropic") {
			price("anthropic", alias.model);
			const provider = claudeProvider(endpoint("anthropic"), alias.model, (model) => price("anthropic", model));
			models.setProvider(counted(sendingBy(provider, mainLoop), paid));
			const target = provider.getModels().find((model) => model.id === alias.model);

			if (target === undefined) throw new Error("Claude alias model is missing");
			aliases[name] = { ...alias, kind: "llm", paid, target };
		} else if (alias.route === "openai") {
			const { baseUrl, apiKey } = endpoint("openai");

			const limits = OPENAI_LIMITS.get(alias.model) ?? UNLISTED_OPENAI_LIMITS;

			const target: Model<"openai-responses"> = {
				id: alias.model,
				name: alias.model,
				provider: "openai",
				api: "openai-responses",
				baseUrl,
				reasoning: true,
				input: ["text", "image"],
				cost: price("openai", alias.model),
				contextWindow: limits.maxInput,
				maxTokens: limits.maxTokens,
			};

			const previous = models.getModels("openai");
			models.setProvider(
				counted(
					sendingBy(
						createProvider({ id: "openai", models: [...previous, target], auth: { apiKey: { name: "OPENAI_API_KEY", resolve: async () => ({ auth: { apiKey } }) } }, api: openAIResponsesApi() }),
						mainLoop,
					),
					paid,
				),
			);
			aliases[name] = { ...alias, kind: "llm", paid, target };
		} else if (alias.route === "cerebras") {
			const { baseUrl, apiKey } = endpoint("cerebras");
			const listed = CEREBRAS_MODELS.get(alias.model);

			if (listed === undefined) throw new Error(`the cerebras route has no model ${alias.model}`);
			const target: Model<"openai-completions"> = { ...listed, id: alias.model, provider: "cerebras", api: "openai-completions", baseUrl, reasoning: true, cost: price("cerebras", alias.model) };
			const previous = models.getModels("cerebras");
			models.setProvider(
				counted(
					sendingBy(
						createProvider({
							id: "cerebras",
							models: [...previous, target],
							auth: { apiKey: { name: "CEREBRAS_API_KEY", resolve: async () => ({ auth: { apiKey } }) } },
							api: openAICompletionsApi(),
						}),
						mainLoop,
					),
					paid,
				),
			);
			aliases[name] = { ...alias, kind: "llm", paid, target };
		} else {
			const provider = deciderProvider({ endpoint: () => endpoint("typesafeai") });
			models.setProvider(counted(provider, paid));
			const target = models.getModelOfType("classifier", provider.id, alias.model);

			if (target === undefined) throw new Error("unknown decision model in AI config");
			aliases[name] = { ...alias, kind: "decision", paid, target };
		}
	}

	const secrets = Object.values(ENV_PREFIX).flatMap((prefix) => env[`${prefix}_API_KEY`] || []);

	return { aliases, models, records, fetchAs, secrets, spendUsd: raw.spendUsd, callsPerRun: raw.callsPerRun, callsPerExecution: raw.callsPerExecution };
};
