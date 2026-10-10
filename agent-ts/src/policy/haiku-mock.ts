/**
 * A stand-in for the Decider: Claude Haiku 5.5 through the endpoint answers the same classifier questions with structured output
 * (ADR-0019). It tests the path and the control API. It is not evidence about safety: Haiku is not the model that will run.
 *
 * Measured on this route: valid JSON every time, 1.5 to 1.6 s, about 12 output tokens. Assistant prefill and whitespace
 * stop sequences return 400 here, so this does not use them. Haiku 5.5 needs thinking disabled and rejects `between_tools`.
 */
import {
	type ClassifierApi,
	type ClassifierContext,
	type ClassifierModel,
	type ClassifierOptions,
	type ClassifierResult,
	type Provider,
	createProvider,
} from "@earendil-works/pi-ai";
import { Result } from "better-result";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { apiKeyFromModelsFile, HAIKU_5_5, ENDPOINT_URL, thinkingFields } from "../endpoint.ts";
import { abortableSleep, BadReply, choiceIds, guarded, HttpError, OptionalCount, parseReply, readJson, requestSignal, type Sleep, tokenCount, topOf, usageOf } from "./wire.ts";

export const HAIKU_MOCK_API = "haiku-mock-decisions";

export const HAIKU_MOCK_PROVIDER = "haiku-mock";

const MAX_TOKENS = 128;

export type HaikuMockOptions = {
	/** Where the endpoint listens. Default: `ENDPOINT_URL`. */
	baseUrl?: string;
	/** The key, read when a call starts. Default: `apiKeyFromModelsFile()`. It is never logged and never put in an error. */
	apiKey?: () => string;
	/** Artificial delay after the answer, to look like a slower service. */
	latencyMs?: number;
	/** Identical requests sent in parallel. Their answers become vote shares. */
	samples?: number;
	fetch?: typeof globalThis.fetch;
	sleep?: Sleep;
};

export const haikuMockModel = (baseUrl: string = ENDPOINT_URL): ClassifierModel<typeof HAIKU_MOCK_API> => ({
	id: HAIKU_5_5.id,
	name: "Claude Haiku 5.5 as a decision service",
	api: HAIKU_MOCK_API,
	provider: HAIKU_MOCK_PROVIDER,
	baseUrl,
	type: "classifier",
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
});

const SYSTEM = "You are a fast decision service for an agent playing Minecraft. You judge one screenshot. Answer every question with one of its allowed values, as one JSON object.";

type JsonSchema = { type: "object"; properties: Record<string, { type: "string"; enum: string[] }>; required: string[]; additionalProperties: false };

/** What goes to the endpoint. `output_config.format` is structured output, which the shared `ModelRequest` type has no field for. */
export type HaikuRequest = {
	model: string;
	max_tokens: number;
	system: string;
	thinking: { type: string };
	output_config: { format: { type: "json_schema"; schema: JsonSchema } };
	messages: { role: "user"; content: ({ type: "image"; source: { type: "base64"; media_type: string; data: string } } | { type: "text"; text: string })[] }[];
};

const questionText = (id: string, question: ClassifierContext["questions"][string]): string => {
	if (question.type === "score") throw new Error("the Haiku mock answers choice and bool questions only");

	const meanings =
		question.type === "bool"
			? [`yes: ${question.criteria.true}`, `no: ${question.criteria.false}`]
			: Object.entries(question.criteria).map(([choice, description]) => `${choice}: ${description}`);

	return [`Question ${id}: ${question.instructions}`, ...meanings.map((line) => `- ${line}`)].join("\n");
};

export function haikuRequest(model: ClassifierModel<ClassifierApi>, context: ClassifierContext): HaikuRequest {
	const entries = Object.entries(context.questions);
	const properties = Object.fromEntries(entries.map(([id, question]) => [id, { type: "string" as const, enum: choiceIds(question) }]));
	const text = [`State:\n${JSON.stringify(context.state)}`, ...entries.map(([id, question]) => questionText(id, question))].join("\n\n");

	return {
		model: model.id,
		max_tokens: MAX_TOKENS,
		system: SYSTEM,
		thinking: thinkingFields(HAIKU_5_5.thinking).thinking,
		output_config: { format: { type: "json_schema", schema: { type: "object", properties, required: entries.map(([id]) => id), additionalProperties: false } } },
		messages: [
			{
				role: "user",
				content: [
					...(context.images ?? []).map((image) => ({ type: "image" as const, source: { type: "base64" as const, media_type: image.mimeType, data: image.data } })),
					{ type: "text", text },
				],
			},
		],
	};
}

type Sample = { values: Record<string, string>; input: number; output: number };

const ReplySchema = Type.Object({
	content: Type.Optional(Type.Array(Type.Object({ type: Type.String(), text: Type.Optional(Type.String()) }))),
	usage: Type.Optional(Type.Object({ input_tokens: OptionalCount, output_tokens: OptionalCount, cache_creation_input_tokens: OptionalCount, cache_read_input_tokens: OptionalCount })),
	stop_reason: Type.Optional(Type.String()),
});

/** The model's text is one JSON object. Its values are checked against the questions' own choices. */
const AnswerObject = Type.Record(Type.String(), Type.Unknown());

type HaikuReply = Static<typeof ReplySchema>;

function parseSample(reply: HaikuReply, context: ClassifierContext): Result<Sample, BadReply> {
	const malformed = (why: string) => Result.err(new BadReply({ message: `malformed answer: ${why}` }));

	if (reply.stop_reason === "refusal") return Result.err(new BadReply({ message: "the model refused to answer" }));
	const text = (reply.content ?? []).map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");
	const json = Result.try(() => JSON.parse(text));

	if (json.isErr()) return malformed("not JSON");

	if (!Value.Check(AnswerObject, json.value)) return malformed("not an object");
	const values: Record<string, string> = {};

	for (const [id, question] of Object.entries(context.questions)) {
		const value = json.value[id];

		if (!Value.Check(Type.Union(choiceIds(question).map((choice) => Type.Literal(choice))), value)) return malformed(`no allowed value for ${id}`);
		values[id] = value;
	}

	const usage = reply.usage;
	const input = tokenCount(usage?.input_tokens) + tokenCount(usage?.cache_creation_input_tokens) + tokenCount(usage?.cache_read_input_tokens);

	return Result.ok({ values, input, output: tokenCount(usage?.output_tokens) });
}

/** Vote shares of the samples for each question. A bool's probability is the share of "yes". */
export function tally(context: ClassifierContext, samples: readonly Sample[]): ClassifierResult["answers"] {
	return Object.fromEntries(
		Object.entries(context.questions).map(([id, question]) => {
			const ids = choiceIds(question);
			const shares = Object.fromEntries(ids.map((choice) => [choice, samples.filter((s) => s.values[id] === choice).length / samples.length]));

			if (question.type === "bool") return [id, { type: "bool" as const, probability: shares.yes! }];
			const choice = topOf(ids, shares);

			return [id, { type: "choice" as const, choice, probabilities: shares, confidence: shares[choice]! }];
		}),
	);
}

export function haikuMockProvider(options: HaikuMockOptions = {}): Provider {
	const { apiKey = () => apiKeyFromModelsFile().unwrapOr(""), latencyMs = 0, samples = 1, fetch: send = globalThis.fetch, sleep = abortableSleep } = options;

	if (!Number.isInteger(samples) || samples < 1) throw new Error("samples is a positive integer");

	const callOnce = async (model: ClassifierModel<ClassifierApi>, context: ClassifierContext, key: string, signal: AbortSignal | undefined): Promise<Sample> => {
		const response = await send(`${model.baseUrl.replace(/\/+$/u, "")}/v1/messages`, {
			method: "POST",
			headers: { "x-api-key": key, Authorization: `Bearer ${key}`, "anthropic-version": "2023-06-01", "content-type": "application/json" },
			body: JSON.stringify(haikuRequest(model, context)),
			signal,
		});

		if (!response.ok) throw new HttpError(response.status, response.headers, await response.text());

		const sample = parseReply(ReplySchema, await readJson(response), "response").andThen((reply) => parseSample(reply, context));

		if (sample.isErr()) throw sample.error;

		return sample.value;
	};

	const classify = (model: ClassifierModel<ClassifierApi>, context: ClassifierContext, callOptions?: ClassifierOptions) =>
		guarded("Haiku mock", model, callOptions, async (result) => {
			if (callOptions?.apiKey === undefined) throw new Error(`no API key for provider ${model.provider}`);
			const signal = requestSignal(callOptions);
			const settled = await Promise.allSettled(Array.from({ length: samples }, () => callOnce(model, context, callOptions.apiKey!, signal)));
			const kept = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
			const failed = settled.find((s) => s.status === "rejected");

			if (kept.length === 0 && failed?.status === "rejected") throw failed.reason;

			if (latencyMs > 0) await sleep(latencyMs, signal);
			result.answers = tally(context, kept);
			result.usage = usageOf(
				model,
				kept.reduce((sum, s) => sum + s.input, 0),
				kept.reduce((sum, s) => sum + s.output, 0),
			);
		});

	return createProvider({
		id: HAIKU_MOCK_PROVIDER,
		name: "Haiku mock decisions",
		auth: { apiKey: { name: "endpoint key", resolve: async () => ({ auth: { apiKey: apiKey() } }) } },
		models: [haikuMockModel(options.baseUrl)],
		classifiers: { [HAIKU_MOCK_API]: { classify } },
	});
}
