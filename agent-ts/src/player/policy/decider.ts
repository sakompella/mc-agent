/**
 * Perplexity Decider through OpenRouter's alpha decisions route (ADR-0019), outside the endpoint. The wire format is the one of
 * `pplx_request` and `normalize_answers` in `eval/adapters.py`: state is an array of the text and the image parts, and
 * every question is a `choice` question. A bool question goes out as a yes/no choice and comes back as a probability.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type ClassifierAnswer,
	type ClassifierApi,
	type ClassifierContext,
	type ClassifierModel,
	type ClassifierOptions,
	type Provider,
	createProvider,
} from "@earendil-works/pi-ai";
import { REPO_ROOT } from "../paths.ts";
import { abortableSleep, choiceIds, dataUrl, guarded, HttpError, requestSignal, type Sleep, tokenCount, topOf, usageOf } from "./wire.ts";

export const DECIDER_API = "openrouter-decider-alpha";

export const DECIDER_PROVIDER = "openrouter-decider";

export const DECIDER_MODEL_ID = "perplexity/pplx-decider-v1.1-27b";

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

export const deciderModel = (baseUrl: string = DECIDER_BASE_URL): ClassifierModel<typeof DECIDER_API> => ({
	id: DECIDER_MODEL_ID,
	name: "Perplexity Decider v1.1 27B",
	api: DECIDER_API,
	provider: DECIDER_PROVIDER,
	baseUrl,
	type: "classifier",
	input: ["text", "image"],
	cost: { input: 0.02, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32_000,
});

const label = (key: string): string => `${key.charAt(0).toUpperCase()}${key.slice(1).replaceAll("_", " ")}`;

/** The state as the text the Decider reads: "Objective: ..." first, as in the eval, then one line for each other field. */
export function stateText(state: ClassifierContext["state"]): string {
	return Object.entries(state)
		.map(([key, value]) => `${label(key)}: ${typeof value === "string" ? value : JSON.stringify(value)}`)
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

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Probabilities as `normalize_answers` reads them: the ids must match, each is in 0..1, the sum is 1 within 0.002, then they are renormalised. */
export function normalizeAnswer(id: string, ids: readonly string[], answer: unknown): Record<string, number> {
	if (!isRecord(answer)) throw new Error(`malformed answer for ${id}`);

	if (answer.type === "refusal") throw new Error(`the Decider refused to answer ${id}`);
	let probs: Record<string, number>;

	if (answer.type === "noul") {
		const p = Number(answer.noul);
		probs = { yes: p, no: 1 - p };
	} else {
		if (!isRecord(answer.probabilities)) throw new Error(`malformed answer for ${id}: no probabilities`);
		probs = Object.fromEntries(Object.entries(answer.probabilities).map(([key, value]) => [key, Number(value)]));
	}

	const keys = Object.keys(probs);

	if (keys.length !== ids.length || !ids.every((choice) => choice in probs)) throw new Error(`malformed answer for ${id}: choices do not match`);

	if (Object.values(probs).some((p) => !Number.isFinite(p) || p < 0 || p > 1)) throw new Error(`malformed answer for ${id}: invalid probability`);
	const total = Object.values(probs).reduce((sum, p) => sum + p, 0);

	if (Math.abs(total - 1) > SUM_TOLERANCE) throw new Error(`malformed answer for ${id}: probabilities do not sum to one`);

	return Object.fromEntries(Object.entries(probs).map(([key, p]) => [key, p / total]));
}

function parseAnswers(context: ClassifierContext, answers: unknown): Record<string, ClassifierAnswer> {
	if (!isRecord(answers)) throw new Error("malformed response: no answers");

	return Object.fromEntries(
		Object.entries(context.questions).map(([id, question]): [string, ClassifierAnswer] => {
			const ids = choiceIds(question);
			const probs = normalizeAnswer(id, ids, answers[id]);

			if (question.type === "bool") return [id, { type: "bool", probability: probs.yes! }];
			const choice = topOf(ids, probs);

			return [id, { type: "choice", choice, probabilities: probs, confidence: probs[choice]! }];
		}),
	);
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
	const post = async (url: string, key: string, body: unknown, signal: AbortSignal | undefined): Promise<unknown> => {
		for (let attempt = 0; ; attempt += 1) {
			const response = await send(url, {
				method: "POST",
				headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "User-Agent": USER_AGENT },
				body: JSON.stringify(body),
				signal,
			});

			if (response.ok) return response.json();
			const text = await response.text();
			const wait = retryWaitMs(response.headers);

			if (attempt === 0 && RETRY_STATUSES.includes(response.status) && !text.includes("quota_exceeded") && wait <= MAX_RETRY_WAIT_MS) {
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
			const reply = await post(url, callOptions.apiKey, deciderRequest(model, context), requestSignal(callOptions));

			if (!isRecord(reply)) throw new Error("malformed response");

			if (reply.success === false) throw new Error("the service reported a failure");
			const body = isRecord(reply.result) ? reply.result : reply;
			const usage = isRecord(body.usage) ? body.usage : {};
			// Billed even when the answers are malformed, so usage is set before they are parsed.
			result.usage = usageOf(model, tokenCount(usage.input_tokens ?? usage.prompt_tokens), tokenCount(usage.output_tokens ?? usage.completion_tokens), [usage.cost, body.cost].find((cost) => typeof cost === "number") as number | undefined);
			result.answers = parseAnswers(context, body.answers);
		});

	return createProvider({
		id: DECIDER_PROVIDER,
		name: "Perplexity Decider via OpenRouter",
		auth: { apiKey: { name: "OpenRouter key", resolve: async () => ({ auth: { apiKey: apiKey() } }) } },
		models: [deciderModel(options.baseUrl)],
		classifiers: { [DECIDER_API]: { classify } },
	});
}
