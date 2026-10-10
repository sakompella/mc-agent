import type { ClassifierApi, ClassifierModel, ClassifierOptions, ClassifierResult, ImageContent, Usage } from "@earendil-works/pi-ai";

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

export const tokenCount = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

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

/** The ids of an answer set, in the order the question lists them. */
// SAFETY: a choice question carries its criteria as text by id.
export const choiceIds = (question: { type: string; criteria: unknown }): string[] => (question.type === "bool" ? ["yes", "no"] : Object.keys(question.criteria as Record<string, string>));

/** The top id of a share table. A tie goes to the earlier id, so the answer does not depend on map order. */
export const topOf = (ids: readonly string[], shares: Readonly<Record<string, number>>): string => ids.reduce((best, id) => ((shares[id] ?? 0) > (shares[best] ?? 0) ? id : best), ids[0]!);
