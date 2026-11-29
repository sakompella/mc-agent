import { createModels, createProvider, type Model, type Provider, type StreamOptions } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import defaults from "../ai-defaults.json";
import { noteProviderTiming, TimedChunk } from "./provider-timing.ts";
import { claudeProvider } from "./models/claude.ts";
import { REQUEST_LABELS } from "./models/request-labels.ts";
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
				{ route: Route, model: Type.String({ minLength: 1 }), effort: Type.Optional(Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("max")])) },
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
 * `provider` with each request that has a `sessionId` (pi-durable gives each conversation its own, its compaction summaries' requests too) carrying it as `prompt_cache_key`,
 * the field Cerebras takes to route a conversation's requests to the cache that holds its prefix: cached tokens don't count toward its token limits.
 * pi-ai sets the key itself only for api.openai.com.
 */
/** A request's JSON body, whatever its fields. */
const RequestBody = Type.Object({}, { additionalProperties: true });

/** `provider` with each request's parsed stream chunks given to `noteProviderTiming`, so a call's span can carry the provider's timing. */
const timedByProvider = (provider: Provider): Provider => {
	const timed = <Options extends StreamOptions>(options: Options | undefined): Options | undefined => {
		if (options === undefined) return options;

		return {
			...options,
			onProviderStreamEvent: async (chunk, model) => {
				if (Value.Check(TimedChunk, chunk)) noteProviderTiming(chunk);
				await options.onProviderStreamEvent?.(chunk, model);
			},
		};
	};

	return {
		...provider,
		stream: (model, context, options) => provider.stream(model, context, timed(options)),
		streamSimple: (model, context, options) => provider.streamSimple(model, context, timed(options)),
	};
};

const cachedBySession = (provider: Provider): Provider => {
	const keyed = <Options extends StreamOptions>(options: Options | undefined): Options | undefined => {
		const key = options?.sessionId;

		if (options === undefined || key === undefined) return options;

		return {
			...options,
			onPayload: async (payload, model) => {
				const changed = (await options.onPayload?.(payload, model)) ?? payload;

				return Value.Check(RequestBody, changed) ? { ...changed, prompt_cache_key: key } : changed;
			},
		};
	};

	return {
		...provider,
		stream: (model, context, options) => provider.stream(model, context, keyed(options)),
		streamSimple: (model, context, options) => provider.streamSimple(model, context, keyed(options)),
	};
};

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
 * and the request labels are that table's: session affinity headers, and no `store` field or `developer` role. `cost` is the model's list price in USD per
 * million tokens, with no cache rates; a route the machine declares zero-priced (`CEREBRAS_PRICE_ZERO=1`) costs 0 whatever it says here.
 *
 * Kimi K3.1 Pro takes its image input and its `low`, `medium`, `high` and `max` reasoning levels from Cerebras' documentation (inference-docs.cerebras.ai,
 * 2026-11-09 change log): it always reasons and takes no `none`. Cerebras requires the full assistant reply, reasoning and tool calls, in later requests and takes no `clear_thinking` from Kimi; pi-ai's chat completions adapter
 * sends a reply's reasoning back under the field it arrived in, `reasoning`, as the documentation shows, and a test holds that to a recorded request shape.
 * The hackathon's trial model is `moonshotai-kimi-k3.1-pro-trial` on the standard API and key (private preview until 2026-11-23 10:00 PT). Its limits are those of the organization's Cerebras console (2026-11-21): a 262,144-token window,
 * 40,960 answer tokens, 1,000 requests a minute, and, since Cerebras halved every participant's quota on 2026-11-21, 500,000 tokens and 50,000 uncached tokens a minute (cached tokens are not counted against that), and 10 images a request. It reasons only when a request sends `reasoning_effort`, which an alias with an `effort` does.
 * Cerebras holds a request to the quota by its input plus `max_completion_tokens`, so the answer limit here is 12,288, under the console's 40,960, to leave the request's input room under the 50,000. The price is 0 while the endpoint is zero-priced.
 * A Dedicated endpoint is named by its ID (`dedicatedEnv`, optional here: left out, the request names the model's id).
 */
const CEREBRAS_MODELS = new Map<
	string,
	Pick<Model<"openai-completions">, "name" | "input" | "contextWindow" | "maxTokens" | "thinkingLevelMap" | "compat" | "headers" | "cost"> & { dedicated?: true; requestImages?: number }
>([
	[
		"qwen-3.8-27b",
		{
			name: "Qwen 3.8 27B (Cerebras)",
			input: ["text", "image"],
			contextWindow: 65_536,
			maxTokens: 32_768,
			thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
			compat: { sendSessionAffinityHeaders: true, supportsStore: false, supportsDeveloperRole: false },
			headers: { ...REQUEST_LABELS },
			cost: { input: 0.99, output: 1.49, cacheRead: 0, cacheWrite: 0 },
		},
	],
	[
		"moonshotai-kimi-k3.1-pro-trial",
		{
			name: "Kimi K3.1 Pro (Cerebras)",
			input: ["text", "image"],
			contextWindow: 262_144,
			maxTokens: 12_288,
			thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: "max" },
			compat: { sendSessionAffinityHeaders: true, supportsStore: false, supportsDeveloperRole: false },
			headers: { ...REQUEST_LABELS },
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			dedicated: true,
		},
	],
]);

/**
 * The settings of a `dedicated` Cerebras model are the host environment's, beside the route's pair: Cerebras serves it on a Dedicated endpoint, which a request names by the
 * endpoint ID the organization is assigned, not by the model's name. With `P` the model's id in capitals and `_` for each other character (`CEREBRAS_MOONSHOTAI_KIMI_K3_1_PRO_TRIAL`),
 * `P_ENDPOINT_ID` is that ID, and `P_BASE_URL` and `P_API_KEY` are the endpoint's own where it is not behind the route's. Each left out is the route's pair's, and the model's name for the ID.
 */
const dedicatedEnv = (model: string): string => `CEREBRAS_${model.toUpperCase().replaceAll(/[^A-Z0-9]/g, "_")}`;

/**
 * The most bytes a request body may have on each route: Anthropic's documented 32 MB for a Messages request, OpenAI's 50 MB for a request's
 * images, and on Cerebras 8 MB, under the 10 MiB total request payload its documentation gives (text, base64 and JSON overhead included;
 * inference-docs.cerebras.ai/capabilities/image-inputs, 2026-11-21). A route not listed gets 1 MB. The main loop's image window keeps its requests
 * under the main model's route's limit less the request's text (`imageBytesFor`).
 */
const REQUEST_BYTES = new Map<string, number>([
	["anthropic", 32_000_000],
	["openai", 50_000_000],
	["cerebras", 8_000_000],
]);

/**
 * The routes whose rate limit a turn and a compaction summary together would pass: Cerebras holds a request to the minute's uncached token quota by its input plus
 * `max_completion_tokens`, so a summary and a turn in the same minute can be refused (the Kimi trial's 429s, 2026-11-21). The main loop keeps the two apart on these.
 */
const TIGHT_RATE_LIMIT_ROUTES: ReadonlySet<string> = new Set(["cerebras"]);

export const tightRateLimit = (route: string): boolean => TIGHT_RATE_LIMIT_ROUTES.has(route);

export const requestBytesOf = (route: string): number => REQUEST_BYTES.get(route) ?? 1_000_000;

/**
 * The most images a request may carry on each route, where one is documented: ten on Cerebras, the most a Pay as You Go account's request takes on its
 * shared endpoints; one more gets a 413 whatever its bytes (the 2026-11-15 request with eleven frames that failed was 1.5 MB, under the byte limit).
 * A model's entry may override its route's (`requestImages` in `CEREBRAS_MODELS`): Kimi K3.1 Pro on a Dedicated endpoint would take 100 (inference-docs.cerebras.ai/capabilities/image-inputs), but the
 * hackathon trial's console shows 10 for it, so it has none. A route not listed has no limit of its own, and the main loop's image window (`IMAGE_WINDOW`) applies.
 */
const REQUEST_IMAGES = new Map<string, number>([["cerebras", 10]]);

export const requestImagesOf = (route: string | undefined, model?: string): number => {
	if (route === undefined) return Infinity;

	return (route === "cerebras" && model !== undefined ? CEREBRAS_MODELS.get(model)?.requestImages : undefined) ?? REQUEST_IMAGES.get(route) ?? Infinity;
};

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
	run?: string,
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

	/** The run's id as `X-Session-ID` on every request of every model, the main loop's, its task children's, its summaries' and the SDK's `ai.*` calls alike, so that a gateway keeps one run's requests on one backend and its prompt cache. */
	const session = Object.fromEntries(run === undefined ? [] : [["X-Session-ID", run]]);
	const models = createModels();
	const mainLoop = fetchAs(MAIN_LOOP_SERVICE, { attemptMs: mainLoopAttemptMs });
	const aliases: Record<string, ModelAlias> = {};

	for (const [name, alias] of Object.entries(raw.aliases)) {
		const paid = !isPriceZero(alias.route);

		if (alias.route === "anthropic") {
			price("anthropic", alias.model);
			const provider = claudeProvider(endpoint("anthropic"), alias.model, (model) => price("anthropic", model), session);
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
				headers: session,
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
			const listed = CEREBRAS_MODELS.get(alias.model);

			if (listed === undefined) throw new Error(`the cerebras route has no model ${alias.model}`);
			const own = listed.dedicated === true ? dedicatedEnv(alias.model) : undefined;
			const given = (suffix: string): string | undefined => (own === undefined ? undefined : env[`${own}_${suffix}`] || undefined);
			const shared = given("BASE_URL") !== undefined && given("API_KEY") !== undefined ? undefined : endpoint("cerebras");
			const baseUrl = given("BASE_URL") ?? shared?.baseUrl ?? "";
			const apiKey = given("API_KEY") ?? shared?.apiKey ?? "";
			const providerId = own === undefined ? "cerebras" : `cerebras-${alias.model}`;
			const { dedicated: _dedicated, requestImages: _requestImages, ...modelFacts } = listed;

			const target: Model<"openai-completions"> = {
				...modelFacts,
				id: given("ENDPOINT_ID") ?? alias.model,
				headers: { ...modelFacts.headers, ...session },
				provider: providerId,
				api: "openai-completions",
				baseUrl,
				reasoning: true,
				cost: isPriceZero("cerebras") ? ZERO_PRICE : listed.cost,
			};

			const previous = models.getModels(providerId);
			models.setProvider(
				counted(
					sendingBy(
						cachedBySession(
							timedByProvider(
								createProvider({
									id: providerId,
									models: [...previous, target],
									auth: { apiKey: { name: own === undefined ? "CEREBRAS_API_KEY" : `${own}_API_KEY`, resolve: async () => ({ auth: { apiKey } }) } },
									api: openAICompletionsApi(),
								}),
							),
						),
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

	const secrets = [
		...Object.values(ENV_PREFIX).flatMap((prefix) => env[`${prefix}_API_KEY`] || []),
		...Object.entries(env).flatMap(([name, value]) => (/^CEREBRAS_.+_API_KEY$/.test(name) && value ? [value] : [])),
	];

	return { aliases, models, records, fetchAs, secrets, spendUsd: raw.spendUsd, callsPerRun: raw.callsPerRun, callsPerExecution: raw.callsPerExecution };
};
