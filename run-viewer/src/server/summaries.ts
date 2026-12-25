import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Clock, Context, Duration, Effect, Layer, Option, Queue, Redacted, type Scope, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import type { Json } from "@lamo/core/json";
import { pythonDumps } from "@lamo/core/python-json";
import type { Run, Summaries } from "../wire.ts";
import { clip, readText } from "./python.ts";
import { type Attempt, type Cache, decodeCache, reported, spent, storyWindowsOf, withLegacyAnswers } from "./summary-cache.ts";
import { answerText, estimate, FIELD, type Kind, MODEL, type ModelRequest, request, requestKey } from "./summary-requests.ts";
import { evidence, storyWindows, type Timeline, timeline } from "./summary-timeline.ts";

/**
 * Summaries of a run for the user's page (README.md, "Summaries"): a line for each complicated tool call and story paragraphs, which a model writes from the run's records (`summary-timeline.ts`).
 * The agent is never asked to explain itself and never sees them (ADR-0042).
 *
 * A window is ready once the run has stopped, or `SETTLE_MS` after its end; it is then frozen with its evidence in the cache, so later records never change it.
 * The page gets a run's stories all at once: while a model is still answering some windows, it gets those it was last given, none at first, with how many are answered; a live run's windows join together as each batch finishes.
 * Each request is keyed by the hash of its Python JSON text and its answer cached per run in `<summaries root>/<run id>.json`, so the caches the Python viewer wrote stay found. A story window's answer made before the request dropped `previous` for the objective is copied to its new key when the run is viewed, so it is not asked again.
 */

const OBJECTIVE_CHARS = 1_000;

/** Calls to the model at once, across calls and stories and across runs. */
const CONCURRENCY = 6;

/** How long a run waits after each failed call in a row; after the last, it waits for a request it has not asked for before. */
const RETRY_MS = [30_000, 120_000, 600_000];

/** How long after a window's end every record source has written what falls in it. */
const SETTLE_MS = 20_000;

const CALL_TIMEOUT = Duration.seconds(120);

/** A model's reply: the text of its answer, if it gave one, and the tokens it reports, if it does. */
export interface Reply {
	readonly output: string | undefined;
	readonly inputTokens: number | undefined;
	readonly outputTokens: number | undefined;
}

export class SummaryCallFailed extends Schema.TaggedError<SummaryCallFailed>()("SummaryCallFailed", { reason: Schema.String }) {}

/** The model the summaries ask. Absent, summaries are off. */
export class SummaryModel extends Context.Service<SummaryModel, { ask(body: Json): Effect.Effect<Reply, SummaryCallFailed> }>()("run-viewer/SummaryModel") {
	/** The OpenAI Responses endpoint at `baseUrl`, the `openai` route of the root `.env` (ADR-0007). */
	static readonly layer = (baseUrl: string, key: Redacted.Redacted<string>): Layer.Layer<SummaryModel, never, HttpClient.HttpClient> =>
		Layer.effect(
			SummaryModel,
			Effect.gen(function* () {
				const client = yield* HttpClient.HttpClient;

				const Answer = Schema.Struct({
					output: Schema.optional(
						Schema.NullOr(
							Schema.Array(
								Schema.Struct({
									type: Schema.optional(Schema.String),
									content: Schema.optional(Schema.NullOr(Schema.Array(Schema.Struct({ type: Schema.optional(Schema.String), text: Schema.optional(Schema.String) })))),
								}),
							),
						),
					),
					usage: Schema.optional(Schema.NullOr(Schema.Struct({ input_tokens: Schema.optional(Schema.Number), output_tokens: Schema.optional(Schema.Number) }))),
				});

				const ask = (body: Json): Effect.Effect<Reply, SummaryCallFailed> =>
					HttpClientRequest.post(`${baseUrl.replace(/\/+$/, "")}/responses`).pipe(
						HttpClientRequest.bearerToken(key),
						HttpClientRequest.bodyJsonUnsafe(body),
						client.execute,
						Effect.flatMap(HttpClientResponse.filterStatusOk),
						Effect.flatMap(HttpClientResponse.schemaBodyJson(Answer)),
						Effect.map((reply): Reply => {
							const texts = (reply.output ?? []).flatMap((item) => (item.type === "message" ? (item.content ?? []) : [])).flatMap((part) => (part.type === "output_text" ? [part.text] : []));

							return { output: texts[0], inputTokens: reply.usage?.input_tokens, outputTokens: reply.usage?.output_tokens };
						}),
						Effect.timeoutOrElse({ duration: CALL_TIMEOUT, orElse: () => Effect.fail(new SummaryCallFailed({ reason: "TimeoutError: timed out" })) }),
						Effect.mapError((error) => (error instanceof SummaryCallFailed ? error : new SummaryCallFailed({ reason: `${error._tag}: ${error.message}` }))),
					);

				return SummaryModel.of({ ask });
			}),
		);
}

interface Wanted {
	bodies: ReadonlyArray<readonly [key: string, kind: Kind, body: ModelRequest]>;
	retryAt: number;
	failures: number;
	error: string | null;
}

/** A request the page waits for: when its moment was, its key, and the body. */
type Asked = readonly [at: number, key: string, kind: Kind, body: ModelRequest];

/** Each complicated call's line from the cache, and the requests for those not answered yet. */
const callLines = (line: Timeline, cache: Cache) => {
	const asked: Array<Asked> = [];
	const calls: Array<{ readonly call: string; readonly text: string }> = [];

	for (const call of line.calls) {
		const body = request("call", call.evidence);
		const key = requestKey(body);
		const text = Option.fromUndefinedOr(cache.answers[key]).pipe(Option.flatMap((answer) => Option.fromUndefinedOr(answerText("call", answer.answer))));

		if (Option.isSome(text)) calls.push({ call: call.id, text: text.value });
		else asked.push([call.at, key, "call", body]);
	}

	return { calls, asked };
};

/** Each story window's paragraph from the cache, and the requests for those not answered yet. */
const storyAnswers = (windows: ReturnType<typeof storyWindowsOf>, cache: Cache, objective: string | undefined) => {
	const asked: Array<Asked> = [];
	const answered: Array<Summaries["stories"][number]> = [];

	for (const window of windows) {
		const body = request("story", window.evidence, objective);
		const key = requestKey(body);
		const answer = cache.answers[key];
		const text = answer === undefined ? undefined : answerText("story", answer.answer);

		if (text === undefined) asked.push([window.end, key, "story", body]);
		else answered.push({ start: window.start, end: window.end, text });
	}

	return { answered, asked };
};

/** Serves a run's summaries from its cache file and, with a model, makes the missing ones oldest first, `CONCURRENCY` at a time, never twice for one request and never past the run's cap, counting the calls in flight at their estimates. */
export class Summarizer extends Context.Service<Summarizer, { view(run: Run): Effect.Effect<Summaries> }>()("run-viewer/Summarizer") {
	static readonly layer = (root: string, capTokens: number): Layer.Layer<Summarizer, never, never> => Layer.effect(Summarizer, summarizer(root, capTokens, Option.none()));

	static readonly layerWithModel = (root: string, capTokens: number): Layer.Layer<Summarizer, never, SummaryModel> =>
		Layer.effect(Summarizer, SummaryModel.pipe(Effect.flatMap((model) => summarizer(root, capTokens, Option.some(model)))));
}

const summarizer = (root: string, capTokens: number, model: Option.Option<SummaryModel["Service"]>) =>
	Effect.gen(function* () {
		const wanted = new Map<string, Wanted>();
		const published = new Map<string, Summaries["stories"]>();
		const inFlight = new Map<string, { readonly run: string; readonly tokens: number }>();
		const wake = yield* Queue.sliding<void>(1);
		const fileOf = (run: string): string => join(root, `${run}.json`);

		const load = (run: string): Cache => {
			const text = readText(fileOf(run));

			return text === undefined ? { windows: [], answers: {}, attempts: [] } : decodeCache(text);
		};

		const save = (run: string, cache: Cache): void => {
			mkdirSync(root, { recursive: true });
			const temporary = join(root, `${run}.tmp`);
			writeFileSync(temporary, pythonDumps({ ...cache }));
			renameSync(temporary, fileOf(run));
		};

		/** Remembers the requests a run's page wants answered, so `dispatch` makes them; a run that wants new requests starts its retries over. */
		const want = (run: string, bodies: Wanted["bodies"], on: boolean, error: string | null) =>
			Effect.gen(function* () {
				const known = wanted.get(run);

				if (!on || bodies.length === 0) {
					wanted.delete(run);

					return;
				}

				const asksNew = known === undefined || bodies.some(([key]) => !known.bodies.some(([seen]) => seen === key));

				wanted.set(run, { bodies, retryAt: asksNew ? 0 : known.retryAt, failures: asksNew ? 0 : known.failures, error });
				yield* Queue.offer(wake, undefined);
			});

		const view = (run: Run): Effect.Effect<Summaries> =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const line = timeline(run);
				const cache = load(run.id);
				const ready = line.stopped ? line : { ...line, settled: Math.min(line.settled, now - SETTLE_MS) };
				const ends = cache.windows.filter((one) => one.kind === "story").map((one) => one.end);
				const last = ends.length === 0 ? run.startedAt : ends.reduce((most, end) => Math.max(most, end), Number.NEGATIVE_INFINITY);
				const frozen = storyWindows(ready, last).map((one) => ({ kind: "story", start: one.start, end: one.end, evidence: evidence(ready, one) }));
				const objective = run.objective === null ? undefined : clip(run.objective, OBJECTIVE_CHARS);
				const current = withLegacyAnswers(frozen.length === 0 ? cache : { ...cache, windows: [...cache.windows, ...frozen] }, objective);

				if (current !== cache) save(run.id, current);
				const windows = storyWindowsOf(current);
				const lines = callLines(line, current);
				const told = storyAnswers(windows, current, objective);
				const asked = [...lines.asked, ...told.asked];
				const bodies = asked.toSorted((a, b) => a[0] - b[0]).map(([, key, kind, body]) => [key, kind, body] as const);
				const first = bodies[0];
				const fits = first === undefined || spent(current) + estimate(first[2]) <= capTokens;
				const state = Option.isNone(model) ? "off" : fits ? "on" : "capped";
				const stories = state !== "on" || told.answered.length === windows.length ? told.answered : (published.get(run.id) ?? []);
				published.set(run.id, stories);
				const error = wanted.get(run.id)?.error ?? null;

				yield* want(run.id, bodies, state === "on", error);

				const counted = current.attempts.map(reported);
				const spend = { calls: counted.length, inputTokens: counted.reduce((sum, one) => sum + one.inputTokens, 0), outputTokens: counted.reduce((sum, one) => sum + one.outputTokens, 0) };

				return { state, model: MODEL, spend, capTokens, pending: asked.length, error, calls: lines.calls, stories, storyProgress: { answered: told.answered.length, total: windows.length } };
			});

		const flightId = (run: string, key: string): string => `${run}/${key}`;

		/** The cache of a run whose requests are wanted; without one that reads, the run is wanted no more, and its page says why when it is viewed. */
		const wantedCache = (run: string): Cache | undefined => {
			try {
				return load(run);
			} catch {
				wanted.delete(run);

				return undefined;
			}
		};

		/** The next call to make: the oldest wanted request not answered or in flight that fits under its run's cap, or how long to wait for one. */
		const next = (now: number): { readonly run: string; readonly key: string; readonly kind: Kind; readonly body: ModelRequest } | { readonly waitMs: number | undefined } => {
			for (const [run, one] of wanted) {
				if (one.retryAt > now) continue;
				const cache = wantedCache(run);

				if (cache === undefined) continue;
				one.bodies = one.bodies.filter(([key]) => cache.answers[key] === undefined);
				const head = one.bodies.find(([key]) => !inFlight.has(flightId(run, key)));
				const reserved = [...inFlight.values()].filter((call) => call.run === run).reduce((sum, call) => sum + call.tokens, 0);

				if (head !== undefined && spent(cache) + reserved + estimate(head[2]) <= capTokens) return { run, key: head[0], kind: head[1], body: head[2] };

				if (reserved === 0) wanted.delete(run);
			}

			const waits = [...wanted.values()].flatMap((one) => (one.retryAt > now && Number.isFinite(one.retryAt) ? [one.retryAt - now] : []));

			return { waitMs: waits.length === 0 ? undefined : Math.min(...waits) };
		};

		const attempt = (ask: SummaryModel["Service"], key: string, kind: Kind, body: ModelRequest, at: number) =>
			ask.ask(body).pipe(
				Effect.map((reply): readonly [Attempt, Json | undefined] => {
					const tried: Attempt = { key, at, inputTokens: reply.inputTokens ?? 0, outputTokens: reply.outputTokens ?? 0, estimated: false, error: null };
					const answer = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(reply.output ?? ""));

					if (answer === undefined) return [{ ...tried, error: "unusable answer: not JSON" }, undefined];

					if (answerText(kind, answer) === undefined) return [{ ...tried, error: `unusable answer: the answer has no ${FIELD[kind]}` }, undefined];

					return [tried, answer];
				}),
				Effect.catchTag("SummaryCallFailed", (failed) => Effect.succeed([{ key, at, inputTokens: 0, outputTokens: 0, estimated: false, error: failed.reason } satisfies Attempt, undefined] as const)),
			);

		const settle = (ask: SummaryModel["Service"], chosen: { readonly run: string; readonly key: string; readonly kind: Kind; readonly body: ModelRequest }, now: number) =>
			Effect.gen(function* () {
				const [tried, answer] = yield* attempt(ask, chosen.key, chosen.kind, chosen.body, now);

				const unsaved = yield* Effect.try({
					try: () => {
						const cache = load(chosen.run);
						save(chosen.run, { ...cache, attempts: [...cache.attempts, tried], answers: answer === undefined ? cache.answers : { ...cache.answers, [chosen.key]: { kind: chosen.kind, answer } } });
					},
					catch: (error) => new SummaryCallFailed({ reason: `the summary could not be saved: ${String(error)}` }),
				}).pipe(
					Effect.as(null),
					Effect.catchTag("SummaryCallFailed", (failed) => Effect.logError(`${chosen.run}: ${failed.reason}`).pipe(Effect.as(failed.reason))),
				);

				const one = wanted.get(chosen.run);

				if (one === undefined) return;
				one.error = unsaved ?? tried.error;

				if (answer !== undefined && unsaved === null) {
					one.failures = 0;

					return;
				}

				// Count one failure per retry window. A successful sibling can reset the streak while this request is in flight.
				if (one.failures === 0 || one.retryAt <= now) one.failures += 1;
				one.retryAt = (yield* Clock.currentTimeMillis) + (RETRY_MS[one.failures - 1] ?? Number.POSITIVE_INFINITY);
			}).pipe(
				Effect.ensuring(
					Effect.suspend(() => {
						inFlight.delete(flightId(chosen.run, chosen.key));

						return Queue.offer(wake, undefined);
					}),
				),
			);

		const dispatch = (ask: SummaryModel["Service"], scope: Scope.Scope) =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const chosen = inFlight.size >= CONCURRENCY ? { waitMs: undefined } : next(now);

				if ("waitMs" in chosen) {
					yield* chosen.waitMs === undefined ? Queue.take(wake) : Queue.take(wake).pipe(Effect.timeoutOption(Duration.millis(chosen.waitMs)));

					return;
				}

				inFlight.set(flightId(chosen.run, chosen.key), { run: chosen.run, tokens: estimate(chosen.body) });
				yield* Effect.forkIn(settle(ask, chosen, now), scope);
			});

		if (Option.isSome(model)) {
			const scope = yield* Effect.scope;
			yield* Effect.forkScoped(Effect.forever(dispatch(model.value, scope)));
		}

		return Summarizer.of({ view });
	});
