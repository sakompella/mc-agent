import { createModels, createProvider, type Api, type Model, type Provider } from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import defaults from "../ai-defaults.json";
import { CLAUDE_PROVIDER, claudeProvider } from "./models/claude.ts";
import { deciderProvider } from "./models/decider.ts";
import { listPrice, NO_PRICE, type Price } from "./models/prices.ts";
import { AI_LIMITS, type AiOptions, type ModelAlias } from "./ai.ts";
import { NO_CALL_DEADLINE_MS, type RateLimits } from "./rate-limits.ts";

/** The APIs an alias can name: Anthropic Messages for Claude, OpenAI Responses for GPT, and the TypeSafe decisions request for `ai.decide`. */
const Route = Type.Union([Type.Literal("anthropic"), Type.Literal("openai"), Type.Literal("typesafeai")]);

type Route = Static<typeof Route>;

/** A route's endpoint is the pair `<prefix>_BASE_URL` and `<prefix>_API_KEY` of the host environment. */
const ENV_PREFIX = { anthropic: "ANTHROPIC", openai: "OPENAI", typesafeai: "TYPESAFEAI" } as const satisfies Record<Route, string>;

/**
 * The headers `<prefix>_CUSTOM_HEADERS` of the host environment puts on every request of the Anthropic or OpenAI route: one `Name: Value`
 * per line, as Claude Code reads ANTHROPIC_CUSTOM_HEADERS. A line without a name does not start the table.
 */
const customHeaders = (route: "anthropic" | "openai", env: NodeJS.ProcessEnv): Record<string, string> => {
	const name = `${ENV_PREFIX[route]}_CUSTOM_HEADERS`;
	const lines = (env[name] ?? "").split("\n").filter((line) => line.trim() !== "");

	return Object.fromEntries(
		lines.map((line) => {
			const colon = line.indexOf(":");

			if (colon < 1) throw new Error(`${name} has a line that is not Name: Value`);

			return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
		}),
	);
};

const Rate = Type.Number({ minimum: 0 });

const ModelPrice = Type.Object({ input: Rate, output: Rate, cacheRead: Rate, cacheWrite: Rate }, { additionalProperties: false });

export const AiConfig = Type.Object(
	{
		aliases: Type.Record(
			Type.String(),
			Type.Object(
				{
					route: Route,
					model: Type.String({ minLength: 1 }),
					effort: Type.Optional(Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("max")])),
					/** False for a model that takes no image input (`modelInput`); a model takes images unless its alias says false. */
					imageInput: Type.Optional(Type.Boolean()),
				},
				{ additionalProperties: false },
			),
		),
		/** What this run's endpoints charge for a model in USD per million tokens, by model id, where it is not the model's list price: 0 for an endpoint that costs the run nothing. */
		prices: Type.Optional(Type.Record(Type.String(), ModelPrice)),
		callsPerRun: Type.Optional(Type.Integer({ minimum: 1, maximum: AI_LIMITS.callsPerRun })),
		callsPerExecution: Type.Optional(Type.Integer({ minimum: 1, maximum: AI_LIMITS.callsPerExecution })),
	},
	{ additionalProperties: false },
);

export type AiConfig = Static<typeof AiConfig>;

export const isAiConfig = (value: unknown): value is AiConfig => Value.Check(AiConfig, value);

/** The AI configuration of a run given none: `sandbox/ai-defaults.json`, the main loop's alias `main` on the Anthropic route. */
export const DEFAULT_AI_CONFIG: AiConfig = Value.Parse(AiConfig, defaults);

/** What an alias's model takes as input: text, and images unless the alias has `imageInput: false`. No request to a model without image input carries an image: pi-ai sends each image to it as a line of text. */
export const modelInput = (alias: Pick<AiConfig["aliases"][string], "imageInput">): ("text" | "image")[] => (alias.imageInput === false ? ["text"] : ["text", "image"]);

/**
 * Each model the aliases of `route` name, with what it takes as input. The route's provider holds one model per id, which every alias of that id
 * and a main loop on it share, so a table whose aliases of one model disagree on `imageInput` is refused.
 */
const modelInputsOf = (raw: AiConfig, route: Route): Map<string, Model<Api>["input"]> => {
	const named = new Map<string, { alias: string; input: Model<Api>["input"] }>();

	for (const [alias, { route: aliasRoute, model, imageInput }] of Object.entries(raw.aliases)) {
		if (aliasRoute !== route) continue;
		const input = modelInput({ imageInput });
		const earlier = named.get(model);

		if (earlier !== undefined && earlier.input.includes("image") !== input.includes("image"))
			throw new Error(`the aliases ${earlier.alias} and ${alias} name ${route} model ${model} but disagree on imageInput`);
		named.set(model, earlier ?? { alias, input });
	}

	return new Map([...named].map(([model, { input }]) => [model, input]));
};

/** The run's AI limits, as the manifest records them: the configured ones, or the broker's defaults. */
export const aiLimits = (raw: Static<typeof AiConfig> | undefined) => ({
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
 * The most input tokens and the longest answer of each model on the OpenAI route: each GPT model as OpenAI's model pages give them on 2026-10-28
 * (developers.openai.com/api/docs/models/MODEL): a 1,050,000-token window, of which 922,000 may be input. A model's `contextWindow` is what
 * pi-durable compacts against, so it is set to `maxInput`. A model not listed gets 200k, so its conversation compacts early rather than overflows.
 */
const OPENAI_LIMITS = new Map<string, { maxInput: number; maxTokens: number }>([
	["gpt-6.1-terra", { maxInput: 922_000, maxTokens: 128_000 }],
	["gpt-6.1-sol", { maxInput: 922_000, maxTokens: 128_000 }],
	["gpt-6-luna", { maxInput: 922_000, maxTokens: 128_000 }],
	["gpt-6-astra", { maxInput: 922_000, maxTokens: 128_000 }],
	// subq.ai's Savant 1.4 through a gateway's Responses API: a 4,000,000-token window as subq.ai states it; it reports no output limit.
	["subq-savant-1.4", { maxInput: 4_000_000, maxTokens: 128_000 }],
]);

const UNLISTED_OPENAI_LIMITS = { maxInput: 200_000, maxTokens: 32_768 };

/**
 * The most bytes a request body may have on each route: Anthropic's documented 32 MB for a Messages request and OpenAI's 50 MB for a request's
 * images. A route not listed gets 1 MB. The main loop's image window keeps its requests under the main model's route's limit less the request's text (`imageBytesFor`).
 */
const REQUEST_BYTES = new Map<string, number>([
	["anthropic", 32_000_000],
	["openai", 50_000_000],
]);

export const requestBytesOf = (route: string): number => REQUEST_BYTES.get(route) ?? 1_000_000;

/** The service the main loop's model calls are waited out as, in `rate-limits.jsonl`. */
const MAIN_LOOP_SERVICE = "main-loop";

/** Each main-loop attempt has ten minutes for headers, then ten minutes to finish the body. */
const MAIN_LOOP_ATTEMPT_MS = 600_000;

/**
 * The aliases of `raw` as model targets. The Anthropic and OpenAI endpoints are read here, so a run whose table names one without it does
 * not start; the TypeSafe endpoint is read at each call, so the default table runs without it and only `ai.decide` fails.
 *
 * A model costs its price in the table's `prices`, else its list price; a Claude or GPT model with neither runs at `NO_PRICE`,
 * and its alias is not `priced`, so the records keep what its calls cost as unknown. A table that prices a model no alias names does not start.
 */
export const configuredAiOptions = (
	raw: Static<typeof AiConfig>,
	records: string,
	fetchAs: RateLimits["fetchAs"],
	env: NodeJS.ProcessEnv = process.env,
	mainLoopAttemptMs = MAIN_LOOP_ATTEMPT_MS,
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

	const priceOf = (model: string): Price | undefined => raw.prices?.[model] ?? listPrice(model);
	const price = (model: string): Price => priceOf(model) ?? NO_PRICE;

	/**
	 * The run's id as `X-Session-ID` on every request of every model, the main loop's, its task children's, its summaries' and the SDK's
	 * `ai.*` calls alike: the session affinity header some gateways read, so that one run's requests keep one backend and its prompt cache.
	 */
	const session = Object.fromEntries(run === undefined ? [] : [["X-Session-ID", run]]);
	const models = createModels();
	const mainLoop = fetchAs(MAIN_LOOP_SERVICE, { attemptMs: mainLoopAttemptMs });
	const claudeInputs = modelInputsOf(raw, "anthropic");
	const openaiInputs = modelInputsOf(raw, "openai");

	if (claudeInputs.size > 0) {
		const provider = claudeProvider(endpoint("anthropic"), claudeInputs, price, { ...customHeaders("anthropic", env), ...session });
		models.setProvider(sendingBy(provider, mainLoop));
	}

	if (openaiInputs.size > 0) {
		const { baseUrl, apiKey } = endpoint("openai");

		const gpts = [...openaiInputs].map(([id, input]): Model<"openai-responses"> => {
			const limits = OPENAI_LIMITS.get(id) ?? UNLISTED_OPENAI_LIMITS;

			return {
				id,
				name: id,
				provider: "openai",
				api: "openai-responses",
				baseUrl,
				reasoning: true,
				input,
				cost: price(id),
				contextWindow: limits.maxInput,
				maxTokens: limits.maxTokens,
				headers: { ...customHeaders("openai", env), ...session },
			};
		});

		const provider = createProvider({ id: "openai", models: gpts, auth: { apiKey: { name: "OPENAI_API_KEY", resolve: async () => ({ auth: { apiKey } }) } }, api: openAIResponsesApi() });
		models.setProvider(sendingBy(provider, mainLoop));
	}

	const aliases: Record<string, ModelAlias> = {};

	for (const [name, alias] of Object.entries(raw.aliases)) {
		if (alias.route === "typesafeai") {
			const provider = deciderProvider({ endpoint: () => endpoint("typesafeai") });
			models.setProvider(provider);
			const known = models.getModelOfType("classifier", provider.id, alias.model);

			if (known === undefined) throw new Error("unknown decision model in AI config");
			const target = { ...known, cost: raw.prices?.[alias.model] ?? known.cost, input: modelInput(alias) };
			aliases[name] = { ...alias, kind: "decision", priced: true, target };
		} else {
			const target = models.getModel(alias.route === "anthropic" ? CLAUDE_PROVIDER : "openai", alias.model);

			if (target === undefined) throw new Error(`the ${alias.route} provider is missing ${alias.model}`);
			aliases[name] = { ...alias, kind: "llm", priced: priceOf(alias.model) !== undefined, target };
		}
	}

	const unused = Object.keys(raw.prices ?? {}).filter((model) => !Object.values(raw.aliases).some((alias) => alias.model === model));

	if (unused.length > 0) throw new Error(`the AI config prices ${unused.join(", ")}, which no alias names`);

	const secrets = Object.values(ENV_PREFIX).flatMap((prefix) => env[`${prefix}_API_KEY`] || []);

	return { aliases, models, records, fetchAs, secrets, callsPerRun: raw.callsPerRun, callsPerExecution: raw.callsPerExecution };
};
