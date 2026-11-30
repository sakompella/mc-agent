import { Schema } from "effect";
import { answerText, legacyStoryRequest, request, requestKey } from "./summary-requests.ts";

const Frozen = Schema.Struct({ kind: Schema.String, start: Schema.Number, end: Schema.Number, evidence: Schema.String });

const Attempt = Schema.Struct({ key: Schema.String, at: Schema.Number, inputTokens: Schema.Number, outputTokens: Schema.Number, estimated: Schema.Boolean, error: Schema.NullOr(Schema.String) });

export type Attempt = typeof Attempt.Type;

/** A run's cache file. Caches written before call lines also hold `intent` windows, which nothing reads; those from before the Story dropped its links hold `links` in their windows, ignored. */
const Cache = Schema.Struct({ windows: Schema.Array(Frozen), answers: Schema.Record(Schema.String, Schema.Struct({ kind: Schema.String, answer: Schema.Json })), attempts: Schema.Array(Attempt) });

export type Cache = typeof Cache.Type;

export const decodeCache = Schema.decodeUnknownSync(Schema.fromJsonString(Cache));

export const storyWindowsOf = (cache: Cache) => cache.windows.filter((one) => one.kind === "story").toSorted((a, b) => a.end - b.end);

/** The cache with each story window's answer from before 14b2eb1 also under its key now, so those windows are not asked again. The old keys chain: each held the paragraph before it, so the walk stops at the first window with no old answer. */
export const withLegacyAnswers = (cache: Cache, objective: string | undefined): Cache => {
	const answers = { ...cache.answers };
	let previous: string | undefined;

	for (const window of storyWindowsOf(cache)) {
		const old = cache.answers[requestKey(legacyStoryRequest(window.evidence, previous))];
		const text = old === undefined ? undefined : answerText("story", old.answer);

		if (old === undefined || text === undefined) break;
		previous = text;
		const key = requestKey(request("story", window.evidence, objective));
		answers[key] ??= old;
	}

	return Object.keys(answers).length === Object.keys(cache.answers).length ? cache : { ...cache, answers };
};

/** The tokens the provider reported for an attempt. Older caches hold guesses for calls it reported none for (`estimated`); those count 0. */
export const reported = (attempt: Attempt): Attempt => (attempt.estimated ? { ...attempt, inputTokens: 0, outputTokens: 0 } : attempt);

export const spent = (cache: Cache): number => cache.attempts.map(reported).reduce((sum, one) => sum + one.inputTokens + one.outputTokens, 0);
