/**
 * Perplexity Decider through OpenRouter's alpha decisions route (ADR-0019), outside the Claude endpoint. The wire format is the one of
 * `pplx_request` and `normalize_answers` in `eval/adapters.py`: state is an array of the text and the image parts, and
 * every question is a `choice` question. A bool question goes out as a yes/no choice and comes back as a probability.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord";
import {
	type ClassifierAnswer,
	type ClassifierApi,
	type ClassifierContext,
	type ClassifierModel,
	type ClassifierOptions,
	type Provider,
	createProvider,
} from "@earendil-works/pi-ai";
import { Result } from "better-result";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { REPO_ROOT } from "../paths.ts";
import { abortableSleep, BadReply, choiceIds, dataUrl, guarded, HttpError, noteService, OptionalCount, parseReply, readJson, requestSignal, type Sleep, tokenCount, topOf, usageOf } from "./wire.ts";

export const DECIDER_API = "openrouter-decider-alpha";

export const DECIDER_PROVIDER = "openrouter-decider";

/** Pinned to the dated name so a new model behind `perplexity/pplx-decider-v1.2` cannot replace it unannounced; if Perplexity retires this one, calls fail instead. It replaced v1.1 27B, which lost its endpoints (ADR-0019). */
export const DECIDER_MODEL_ID = "perplexity/pplx-decider-v1.2-20261016";

/** Decider Flash v1.2 takes the Decider's request on the same route, at half the price. */
export const DECIDER_FLASH_MODEL_ID = "perplexity/pplx-decider-flash-v1.2";

/** Mercury Decide takes the Decider's request on the same route (`eval/adapters.py` sends both with `pplx_request`). */
export const MERCURY_MODEL_ID = "inception/mercury-decide";

export const DECIDER_BASE_URL = "https://openrouter.ai/api/alpha";

const USER_AGENT = "clef-minecraft-eval/1.0";

const KEY_NAME = "OPENROUTER_API_KEY";

const RETRY_STATUSES = [429, 502, 503, 504];

/** A wait longer than this is not worth it for a controller that decides twice a second. */
const MAX_RETRY_WAIT_MS = 5_000;

const DEFAULT_RETRY_WAIT_MS = 1_000;

const SUM_TOLERANCE = 0.002;

export type DeciderOptions = {
	/** Default: `DECIDER_BASE_URL`. */
	baseUrl?: string;
	/** The key, read when a call starts. Default: `$OPENROUTER_API_KEY`, else the repo's `.env`. */
	apiKey?: () => string;
	fetch?: typeof globalThis.fetch;
	sleep?: Sleep;
};

/** The value of `name` in a dotenv file, or undefined. The file is read and never printed. */
export function envFileValue(file: string, name: string): string | undefined {
	let text: string;

	try {
		text = readFileSync(file, "utf8");
	} catch {
		return undefined;
	}

	for (const line of text.split("\n")) {
		const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/u.exec(line);

		if (match?.[1] !== name) continue;
		const value = match[2]!.replace(/^(["'])(.*)\1$/u, "$2");

		return value === "" ? undefined : value;
	}

	return undefined;
}

export function deciderApiKey(env: Record<string, string | undefined> = process.env, envFile: string = join(REPO_ROOT, ".env")): string {
	const key = env[KEY_NAME] || envFileValue(envFile, KEY_NAME);

	if (!key) throw new Error(`${KEY_NAME} is not set in the environment or in the repo .env`);

	return key;
}

const decisionsModel = (id: string, name: string, inputCost: number, baseUrl: string): ClassifierModel<typeof DECIDER_API> => ({
	id,
	name,
	api: DECIDER_API,
	provider: DECIDER_PROVIDER,
	baseUrl,
	type: "classifier",
	input: ["text", "image"],
	cost: { input: inputCost, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32_000,
});

export const deciderModel = (baseUrl: string = DECIDER_BASE_URL) => decisionsModel(DECIDER_MODEL_ID, "Perplexity Decider v1.2", 0.02, baseUrl);

export const deciderFlashModel = (baseUrl: string = DECIDER_BASE_URL) => decisionsModel(DECIDER_FLASH_MODEL_ID, "Perplexity Decider Flash v1.2", 0.01, baseUrl);

export const mercuryModel = (baseUrl: string = DECIDER_BASE_URL) => decisionsModel(MERCURY_MODEL_ID, "Mercury Decide", 0.02, baseUrl);

const label = (key: string): string => `${key.charAt(0).toUpperCase()}${key.slice(1).replaceAll("_", " ")}`;

/** The state as the text the Decider reads: "Objective: ..." first, as in the eval, then one line for each other field. */
export function stateText(state: ClassifierContext["state"]): string {
	return Object.entries(state)
		.map(([key, value]) => `${label(key)}: ${Value.Check(Type.String(), value) ? value : JSON.stringify(value)}`)
		.join("\n");
}

export type DeciderRequest = {
	model: string;
	state: (string | { type: "image_url"; image_url: { url: string } })[];
	questions: Record<string, { type: "choice"; instructions: string; criteria: Record<string, string> }>;
};

export function deciderRequest(model: ClassifierModel<ClassifierApi>, context: ClassifierContext): DeciderRequest {
	return {
		model: model.id,
		state: [stateText(context.state), ...(context.images ?? []).map((image) => ({ type: "image_url" as const, image_url: { url: dataUrl(image) } }))],
		questions: Object.fromEntries(
			Object.entries(context.questions).map(([id, question]) => {
				if (question.type === "score") throw new Error("the Decider adapter answers choice and bool questions only");
				const criteria = question.type === "bool" ? { yes: question.criteria.true, no: question.criteria.false } : question.criteria;

				return [id, { type: "choice" as const, instructions: question.instructions, criteria }];
			}),
		),
	};
}

/** A probability the service sends as a number or, like Python's `float()` reads it, as numeric text. */
const Numeric = Type.Union([Type.Number(), Type.String()]);

/** `confidence`, and the body's `model` and `provider`, are only logged, so any value passes: a reply that sends them oddly still classifies. */
const AnswerSchema = Type.Object({ type: Type.Optional(Type.String()), noul: Type.Optional(Numeric), probabilities: Type.Optional(Type.Record(Type.String(), Numeric)), confidence: Type.Optional(Type.Unknown()) });

const BodyFields = {
	answers: Type.Optional(Type.Record(Type.String(), AnswerSchema)),
	usage: Type.Optional(Type.Object({ input_tokens: OptionalCount, prompt_tokens: OptionalCount, output_tokens: OptionalCount, completion_tokens: OptionalCount, cost: OptionalCount })),
	cost: OptionalCount,
	model: Type.Optional(Type.Unknown()),
	provider: Type.Optional(Type.Unknown()),
};

const BodySchema = Type.Object(BodyFields);

/** The reply is the body, or wraps it in `result` next to a `success` flag. */
const ReplySchema = Type.Object({ ...BodyFields, success: Type.Optional(Type.Boolean()), result: Type.Optional(BodySchema) });

export type DeciderAnswer = Static<typeof AnswerSchema>;

export type DeciderBody = Static<typeof BodySchema>;

/** The body of a reply, unwrapped from `result` when it is wrapped. A reply that reports a failure is an error. */
export function parseDeciderReply(reply: JsonValue): Result<DeciderBody, BadReply> {
	const parsed = parseReply(ReplySchema, reply, "response");

	if (parsed.isErr()) return Result.err(parsed.error);

	if (parsed.value.success === false) return Result.err(new BadReply({ message: "the service reported a failure" }));

	return Result.ok(parsed.value.result ?? parsed.value);
}

/** Probabilities as `normalize_answers` reads them: the ids must match, each is in 0..1, the sum is 1 within 0.002, then they are renormalised. */
export function normalizeAnswer(id: string, ids: readonly string[], answer: DeciderAnswer | undefined): Result<Record<string, number>, BadReply> {
	const malformed = (why: string) => Result.err(new BadReply({ message: `malformed answer for ${id}: ${why}` }));

	if (answer === undefined) return malformed("none given");

	if (answer.type === "refusal") return Result.err(new BadReply({ message: `the Decider refused to answer ${id}` }));

	if (answer.type !== "noul" && answer.probabilities === undefined) return malformed("no probabilities");
	const probs = answer.type === "noul" ? { yes: Number(answer.noul), no: 1 - Number(answer.noul) } : Object.fromEntries(Object.entries(answer.probabilities ?? {}).map(([key, value]) => [key, Number(value)]));
	const keys = Object.keys(probs);

	if (keys.length !== ids.length || !ids.every((choice) => choice in probs)) return malformed("choices do not match");

	if (Object.values(probs).some((p) => !Number.isFinite(p) || p < 0 || p > 1)) return malformed("invalid probability");
	const total = Object.values(probs).reduce((sum, p) => sum + p, 0);

	if (Math.abs(total - 1) > SUM_TOLERANCE) return malformed("probabilities do not sum to one");

	return Result.ok(Object.fromEntries(Object.entries(probs).map(([key, p]) => [key, p / total])));
}

function parseAnswers(context: ClassifierContext, answers: DeciderBody["answers"]): Result<Record<string, ClassifierAnswer>, BadReply> {
	if (answers === undefined) return Result.err(new BadReply({ message: "malformed response: no answers" }));
	const parsed: Record<string, ClassifierAnswer> = {};

	for (const [id, question] of Object.entries(context.questions)) {
		const ids = choiceIds(question);
		const probs = normalizeAnswer(id, ids, answers[id]);

		if (probs.isErr()) return Result.err(probs.error);

		if (question.type === "bool") {
			parsed[id] = { type: "bool", probability: probs.value.yes! };
			continue;
		}

		const choice = topOf(ids, probs.value);
		parsed[id] = { type: "choice", choice, probabilities: probs.value, confidence: probs.value[choice]! };
	}

	return Result.ok(parsed);
}

/** Seconds, or an HTTP date, as a wait in ms. */
const retryWaitMs = (headers: Headers): number => {
	const raw = headers.get("retry-after");

	if (raw === null) return DEFAULT_RETRY_WAIT_MS;
	const seconds = Number(raw);
	const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(raw) - Date.now();

	return Number.isFinite(ms) ? Math.max(0, ms) : DEFAULT_RETRY_WAIT_MS;
};

export function deciderProvider(options: DeciderOptions = {}): Provider {
	const { apiKey = deciderApiKey, fetch: send = globalThis.fetch, sleep = abortableSleep } = options;

	/** One retry at most, and only when the service says to wait: 429, 502, 503 or 504 with a short Retry-After. A spent quota is not retried. */
	const post = async (url: string, key: string, body: DeciderRequest, signal: AbortSignal | undefined, requestFetch: typeof globalThis.fetch = send, maxRetries = 1): Promise<JsonValue> => {
		for (let attempt = 0; ; attempt += 1) {
			const response = await requestFetch(url, {
				method: "POST",
				headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "User-Agent": USER_AGENT },
				body: JSON.stringify(body),
				signal,
			});

			if (response.ok) return readJson(response);
			const text = await response.text();
			const wait = retryWaitMs(response.headers);

			if (attempt < maxRetries && RETRY_STATUSES.includes(response.status) && !text.includes("quota_exceeded") && wait <= MAX_RETRY_WAIT_MS) {
				await sleep(wait, signal);
				continue;
			}

			throw new HttpError(response.status, response.headers, text);
		}
	};

	const classify = (model: ClassifierModel<ClassifierApi>, context: ClassifierContext, callOptions?: ClassifierOptions) =>
		guarded("Decider", model, callOptions, async (result) => {
			if (callOptions?.apiKey === undefined) throw new Error(`no API key for provider ${model.provider}`);
			const url = `${model.baseUrl.replace(/\/+$/u, "")}/decisions`;
			const reply = await post(url, callOptions.apiKey, deciderRequest(model, context), requestSignal(callOptions), callOptions?.fetch, callOptions?.maxRetries);

			const parsed = parseDeciderReply(reply);

			if (parsed.isErr()) throw parsed.error;
			const body = parsed.value;
			const usage = body.usage;
			// Billed even when the answers are malformed, so usage is set before they are parsed.
			result.usage = usageOf(model, tokenCount(usage?.input_tokens ?? usage?.prompt_tokens), tokenCount(usage?.output_tokens ?? usage?.completion_tokens), usage?.cost ?? body.cost ?? undefined);
			const answers = parseAnswers(context, body.answers);

			if (answers.isErr()) throw answers.error;
			result.answers = answers.value;
			noteService(result, {
				provider: Value.Check(Type.String(), body.provider) ? body.provider : null,
				resolvedModel: Value.Check(Type.String(), body.model) ? body.model : null,
				confidence: Object.fromEntries(Object.keys(answers.value).map((id) => [id, Value.Check(Type.Number(), body.answers?.[id]?.confidence) ? body.answers[id].confidence : null])),
			});
		});

	return createProvider({
		id: DECIDER_PROVIDER,
		name: "Decision models via OpenRouter",
		auth: { apiKey: { name: "OpenRouter key", resolve: async () => ({ auth: { apiKey: apiKey() } }) } },
		models: [deciderModel(options.baseUrl), deciderFlashModel(options.baseUrl), mercuryModel(options.baseUrl)],
		classifiers: { [DECIDER_API]: { classify } },
	});
}
