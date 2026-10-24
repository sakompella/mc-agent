import type { JsonValue } from "@earendil-works/chord";
import type { ClassifierApi, ClassifierModel, ClassifierOptions, ClassifierResult, ImageContent, Usage } from "@earendil-works/pi-ai";
import { Result, TaggedError } from "better-result";
import { type Static, type TSchema, Type } from "typebox";
import { Value } from "typebox/value";

/** What a call cost, as the service reported it. `inputTokens` is everything the model read, cached or not. */
export type CallUsage = { inputTokens: number; outputTokens: number; costUsd: number | null };

/** Sleeps for `ms`, or rejects when `signal` aborts. Services take it as an option so tests run on virtual time. */
export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export const abortableSleep: Sleep = (ms, signal) =>
	new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);

		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason);
		};

		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, Math.max(0, ms));

		signal?.addEventListener("abort", onAbort, { once: true });
	});

/** A non-2xx answer. The body is clipped: it is for a message, not for the run log. */
export class HttpError extends Error {
	override readonly name = "HttpError";
	constructor(
		readonly status: number,
		readonly headers: Headers,
		body: string,
	) {
		super(`HTTP ${status}: ${body.slice(0, 200)}`);
	}
}

/** A service answer that does not have the shape its contract names. */
export class BadReply extends TaggedError("BadReply")<{ message: string }> {}

/** A token count or a cost. Services send it as a number, leave it out, or send null. */
export const OptionalCount = Type.Optional(Type.Union([Type.Number(), Type.Null()]));

/** The reply as the type of `schema`, or a `BadReply` that names `what`. The schema is the one place a service's JSON is trusted. */
export const parseReply = <Schema extends TSchema>(schema: Schema, reply: JsonValue, what: string): Result<Static<Schema>, BadReply> =>
	Value.Check(schema, reply) ? Result.ok(reply) : Result.err(new BadReply({ message: `malformed ${what}` }));

/** The JSON of a response body. `JSON.parse` yields JSON data, so the type is accurate; whether it has the expected shape is for `parseReply`. */
export const readJson = async (response: Response): Promise<JsonValue> => JSON.parse(await response.text());

/** The text with every occurrence of the secret removed, so a key cannot reach a message, a log or a recorder. */
export const scrub = (text: string, secret: string | undefined): string => (secret === undefined || secret === "" ? text : text.split(secret).join("[redacted]"));

export const dataUrl = (image: ImageContent): string => `data:${image.mimeType};base64,${image.data}`;

/** The caller's signal joined with the call's own time limit. */
export const requestSignal = (options: ClassifierOptions | undefined): AbortSignal | undefined => {
	const timeout = options?.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs);

	return options?.signal !== undefined && timeout !== undefined ? AbortSignal.any([options.signal, timeout]) : (options?.signal ?? timeout);
};

/** Token counts priced at the model's catalog rates. A service that reports its own cost gives it as `costUsd`. */
export function usageOf(model: ClassifierModel<ClassifierApi>, input: number, output: number, costUsd?: number): Usage {
	const priced = { input: (input * model.cost.input) / 1e6, output: (output * model.cost.output) / 1e6 };

	return { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { ...priced, cacheRead: 0, cacheWrite: 0, total: costUsd ?? priced.input + priced.output } };
}

export const tokenCount = (value: number | null | undefined): number => {
	const count = value ?? 0;

	return Number.isFinite(count) && count > 0 ? count : 0;
};

/** The usage block of a Claude messages response. The endpoint reports most of the input as cache reads and writes. */
export const MessagesUsage = Type.Optional(Type.Object({ input_tokens: OptionalCount, output_tokens: OptionalCount, cache_read_input_tokens: OptionalCount, cache_creation_input_tokens: OptionalCount }));

/** A messages response's usage as a call's: `inputTokens` is everything the model read, the uncached input and the cache reads and writes. */
export const callUsageOf = (usage: Static<typeof MessagesUsage> | undefined): CallUsage => ({
	inputTokens: tokenCount(usage?.input_tokens) + tokenCount(usage?.cache_read_input_tokens) + tokenCount(usage?.cache_creation_input_tokens),
	outputTokens: tokenCount(usage?.output_tokens),
	costUsd: null,
});

/**
 * Runs one classify call and never rejects, like the built-in classifiers. A failure becomes `stopReason` "error" with a message
 * that has the secret removed, or "aborted" when the caller's signal fired.
 */
export async function guarded(
	label: string,
	model: ClassifierModel<ClassifierApi>,
	options: ClassifierOptions | undefined,
	run: (result: ClassifierResult) => Promise<void>,
): Promise<ClassifierResult> {
	const result: ClassifierResult = { api: model.api, provider: model.provider, model: model.id, answers: {}, stopReason: "stop", timestamp: Date.now() };

	try {
		await run(result);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		result.answers = {};
		result.stopReason = options?.signal?.aborted ? "aborted" : "error";
		result.errorMessage = `${label}: ${scrub(message, options?.apiKey)}`;
	}

	return result;
}

/** What a service reports about one call beyond the fields of a classifier result: who served it, which model answered, and each answer's own confidence. */
export type ServiceNotes = { provider: string | null; resolvedModel: string | null; confidence: Readonly<Record<string, number | null>> };

const notesByResult = new WeakMap<ClassifierResult, ServiceNotes>();

/** Keeps the notes for the result they belong to. pi-ai's `ClassifierResult` has no field for them, and nothing acts on them: the run log reads them. */
export const noteService = (result: ClassifierResult, notes: ServiceNotes): void => void notesByResult.set(result, notes);

export const serviceNotesOf = (result: ClassifierResult): ServiceNotes | null => notesByResult.get(result) ?? null;

/** The ids of an answer set, in the order the question lists them. */
// SAFETY: a choice question carries its criteria as text by id.
export const choiceIds = (question: { type: string; criteria: unknown }): string[] => (question.type === "bool" ? ["yes", "no"] : Object.keys(question.criteria as Record<string, string>));

/** The top id of a share table. A tie goes to the earlier id, so the answer does not depend on map order. */
export const topOf = (ids: readonly string[], shares: Readonly<Record<string, number>>): string => ids.reduce((best, id) => ((shares[id] ?? 0) > (shares[best] ?? 0) ? id : best), ids[0]!);
