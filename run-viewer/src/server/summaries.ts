import { createHash } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Clock, Context, Duration, Effect, Layer, Option, Predicate, Queue, Redacted, type Scope, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { fieldOf, isFields, type Json } from "@lamo/core/json";
import { pythonDumps } from "@lamo/core/python-json";
import { pythonLength, pythonStr, splitLines } from "@lamo/core/python-text";
import type { Moment, Run, Summaries, ToolMoment } from "../wire.ts";
import { clip, readText, truthy } from "./python.ts";
import { unifiedDiff } from "./unified-diff.ts";

/**
 * Summaries of a run for the user's page (README.md, "Summaries"): a line for each complicated tool call and story paragraphs, which a model writes from the run's records.
 * The agent is never asked to explain itself and never sees them (ADR-0042).
 *
 * The run's activity becomes entries, each at the time the records first hold it. A call is complicated when its code has `CALL_LINES` lines or `CALL_CHARS` characters; its line is asked for once its result is in.
 * Story windows close at a natural boundary (a bash command's end, an event, `STORY_TURNS` model turns), no sooner than `STORY_MIN_MS` after the last one and no later than `STORY_MAX_MS` after their first activity.
 * A window is ready once the run has stopped, or `SETTLE_MS` after its end; it is then frozen with its evidence in the cache, so later records never change it.
 * The page gets a run's stories all at once: while a model is still answering some windows, it gets those it was last given, none at first, with how many are answered; a live run's windows join together as each batch finishes.
 * Each request is keyed by the hash of its Python JSON text and its answer cached per run in `<summaries root>/<run id>.json`, so the caches the Python viewer wrote stay found. A story window's answer made before the request dropped `previous` for the objective is copied to its new key when the run is viewed, so it is not asked again.
 */

export const MODEL = "gpt-6-luna";

const CALL_LINES = 4;

const CALL_CHARS = 240;

const STORY_TURNS = 8;

const STORY_MIN_MS = 60_000;

const STORY_MAX_MS = 180_000;

const EVIDENCE_CHARS = 24_000;

const OBJECTIVE_CHARS = 1_000;

/** Calls to the model at once, across calls and stories and across runs. */
const CONCURRENCY = 6;

/** A high guess, so the estimate of a call's tokens before it is made errs high. */
const CHARS_PER_TOKEN = 3;

/** How long a run waits after each failed call in a row; after the last, it waits for a request it has not asked for before. */
const RETRY_MS = [30_000, 120_000, 600_000];

/** How long after a window's end every record source has written what falls in it. */
const SETTLE_MS = 20_000;

const CALL_TIMEOUT = Duration.seconds(120);

type Kind = "call" | "story";

interface Entry {
	readonly at: number;
	readonly text: string;
	readonly boundary: boolean;
}

const entry = (at: number, text: string, boundary = false): Entry => ({ at, text, boundary });

interface Window {
	readonly start: number;
	readonly end: number;
}

/** A complicated tool call: its id, when its result came back, and what its line is written from. */
interface Call {
	readonly id: string;
	readonly at: number;
	readonly evidence: string;
}

/** What the summaries are made from. `settled` is the time up to which the records are complete: the run's end once it stopped, else the newest moment of the conversation. */
interface Timeline {
	readonly startedAt: number;
	readonly entries: ReadonlyArray<Entry>;
	readonly calls: ReadonlyArray<Call>;
	readonly turns: ReadonlyArray<number>;
	readonly settled: number;
	readonly stopped: boolean;
}

const clock = (ms: number): string => {
	const seconds = Math.max(0, Math.floor(ms / 1000));

	return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

const KEEP_ENDS = { keepEnds: true };

const diff = (path: string, before: string, after: string): string => unifiedDiff(splitLines(before, KEEP_ENDS), splitLines(after, KEEP_ENDS), `${path} before`, `${path} after`, 2);

const editsOf = (args: Json): ReadonlyArray<Json> => {
	const edits = fieldOf(args, "edits");

	return truthy(edits) ? (Array.isArray(edits) ? edits : [edits ?? null]) : [args];
};

const apply = (content: string | undefined, edits: ReadonlyArray<Json>): string | undefined => {
	let text = content;

	for (const edit of edits) {
		const [old, now] = [fieldOf(edit, "oldText"), fieldOf(edit, "newText")];

		if (text === undefined || !Predicate.isString(old) || !Predicate.isString(now) || !text.includes(old)) return undefined;
		const at = text.indexOf(old);
		text = text.slice(0, at) + now + text.slice(at + old.length);
	}

	return text;
};

/** The code a call carries: a command, a program, a file's content or an edit's replacements. */
export const codeOf = (tool: ToolMoment): string | undefined => {
	if (tool.name === "edit")
		return editsOf(tool.args)
			.flatMap((edit) => (isFields(edit) ? [`${pythonStr(edit["oldText"])}\n${pythonStr(edit["newText"])}`] : []))
			.join("\n");

	return [fieldOf(tool.args, "command"), fieldOf(tool.args, "content")].find(Predicate.isString);
};

export const complicated = (tool: ToolMoment): boolean => {
	const code = codeOf(tool);

	return code !== undefined && (code.split("\n").length >= CALL_LINES || pythonLength(code) >= CALL_CHARS);
};

/** A write or edit, as a diff against the file as the run last wrote it when it wrote it before. */
const fileEntry = (at: number, tool: ToolMoment, files: Map<string, string>): Entry => {
	const path = pythonStr(fieldOf(tool.args, "path") ?? "");
	const before = files.get(path);
	const edits = editsOf(tool.args);
	const after = tool.name === "write" ? pythonStr(fieldOf(tool.args, "content") ?? "") : apply(before, edits);
	const failed = tool.ok ? "" : ` (failed: ${clip(tool.result, 300)})`;

	if (after === undefined) {
		const changes = edits.map((edit) => `- ${clip(pythonStr(fieldOf(edit, "oldText") ?? null), 800)}\n+ ${clip(pythonStr(fieldOf(edit, "newText") ?? null), 800)}`).join("\n");

		return entry(at, `edited ${path}${failed}, replacing:\n${changes}`);
	}

	if (tool.ok) files.set(path, after);

	return entry(at, before === undefined ? `wrote ${path}${failed}:\n${clip(after, 6000)}` : `changed ${path}${failed}:\n${clip(diff(path, before, after), 6000)}`);
};

const toolEntry = (tool: ToolMoment, files: Map<string, string>): Entry | undefined => {
	const { end: at, name, args } = tool;

	if (name === "parallel") return undefined;

	if (name === "write" || name === "edit") return fileEntry(at, tool, files);
	const status = tool.ok ? "" : " (error)";
	const code = codeOf(tool);

	if (code !== undefined) return entry(at, `ran ${name}${status}:\n${clip(code, 3000)}\n-> ${clip(tool.result, 800)}`);

	if (name === "read") return entry(at, `read${status} ${pythonStr(fieldOf(args, "path") ?? "")}: ${clip(tool.result, 300)}`);

	return entry(at, `called ${name}${status} ${clip(pythonDumps(args), 600)}\n-> ${clip(tool.result, 400)}`);
};

const readAt = (moment: Moment): number => (moment.kind === "tool" ? moment.end || moment.at : moment.at);

/** Each moment the summaries read, at the time the records first hold it: a tool call when its result came back, a program when it started and when it ended. Frames, client frames and the evaluator are never read. */
export const timeline = (run: Run): Timeline => {
	const files = new Map<string, string>();
	const entries: Array<Entry> = [];
	const calls: Array<Call> = [];
	const turns: Array<number> = [];
	const conversation: Array<number> = [];
	let thought = "";

	for (const m of run.moments.toSorted((a, b) => readAt(a) - readAt(b))) {
		switch (m.kind) {
			case "event":
				conversation.push(m.at);
				entries.push(entry(m.at, `event: ${clip(m.text, 800)}`, true));
				break;
			case "words":
				conversation.push(m.at);
				thought = [m.thinking && `agent thought: ${clip(m.thinking, 1200)}`, m.text && `agent said: ${clip(m.text, 1200)}`].filter((part) => part !== "").join("\n");
				entries.push(entry(m.at, thought));
				break;
			case "tool": {
				conversation.push(m.at);
				const found = toolEntry(m, files);

				if (found !== undefined) {
					entries.push(found);

					if (complicated(m)) calls.push({ id: m.id, at: found.at, evidence: thought ? `${thought}\n\n${found.text}` : found.text });
				}

				break;
			}

			case "look":
				entries.push(entry(m.at, `looked at an image (${m.via} ${m.label})`));
				break;
			case "execution": {
				const program = m.program || m.execution;
				const via = m.bash === null ? "" : ` by bash ${m.bash}`;
				entries.push(entry(m.at, `program ${program} started${via}`));

				if (m.end !== null) {
					const source = m.source === null || files.has(program) ? "" : `, its source:\n${clip(m.source, 3000)}`;
					entries.push(entry(m.end, `program ${program} ended${source}`));
				}

				break;
			}

			case "bash":
				if (m.end !== null) entries.push(entry(m.end, `bash ${m.id} ended: ${pythonStr(m.status)}`, true));

				break;
			case "llm":
				entries.push(entry(m.end, `code asked ${m.name}: ${clip(m.prompt ?? "", 600)}\n-> ${clip(m.answer || m.status, 400)}`));
				break;
			case "log":
				entries.push(entry(m.at, `program log ${m.level} ${m.event} ${clip(pythonDumps(m.fields), 300)}`));
				break;
			case "turn":
				turns.push(m.end);
				break;
			case "frame":
			case "client":
			case "compaction":
				break;
		}
	}

	entries.sort((a, b) => a.at - b.at);
	const stopped = run.status !== "running";
	const last = [...entries.map((one) => one.at), ...turns].reduce((most, at) => Math.max(most, at), run.startedAt);
	const newest = conversation.length === 0 ? run.startedAt : conversation.reduce((most, at) => Math.max(most, at), Number.NEGATIVE_INFINITY);
	const settled = stopped ? Math.max(run.endedAt || last, last) : newest;

	return { startedAt: run.startedAt, entries, calls, turns: turns.toSorted((a, b) => a - b), settled, stopped };
};

/**
 * After `previous`, each window starts at its first activity and closes at its first boundary, but not before `STORY_MIN_MS` after the previous close nor after `STORY_MAX_MS` from its start;
 * a boundary is a bash command's end, an event, or the end of the `STORY_TURNS`th model turn in the window. The last closes with the run.
 */
export const storyWindows = (line: Timeline, from: number): ReadonlyArray<Window> => {
	const natural = line.entries.filter((one) => one.boundary).map((one) => one.at);
	const windows: Array<Window> = [];
	let previous = from;

	for (;;) {
		const first = line.entries.find((one) => one.at > previous)?.at;

		if (first === undefined) break;
		const turns = line.turns.filter((at) => at > previous);
		const bounds = [...natural, ...turns.slice(STORY_TURNS - 1, STORY_TURNS)].toSorted((a, b) => a - b);
		const boundary = bounds.find((at) => at > first);
		let end = boundary === undefined ? first + STORY_MAX_MS : Math.min(Math.max(boundary, previous + STORY_MIN_MS), first + STORY_MAX_MS);

		if (line.stopped) end = Math.min(end, line.settled);

		if (end > line.settled) break;
		windows.push({ start: previous, end });
		previous = end;
	}

	return windows;
};

const inside = (line: Timeline, window: Window): ReadonlyArray<Entry> => line.entries.filter((one) => window.start < one.at && one.at <= window.end);

const evidence = (line: Timeline, window: Window): string =>
	clip(
		inside(line, window)
			.filter((one) => one.text !== "")
			.map((one) => `[${clock(one.at - line.startedAt)}] ${one.text}`)
			.join("\n\n"),
		EVIDENCE_CHARS,
	);

const ABOUT =
	"You watch a programming agent that plays Minecraft by writing TypeScript programs against an SDK and running them with bash in a " +
	"sandbox. You get one stretch of its activity from its records: files it wrote or changed, commands and programs it ran and their " +
	"results, images it looked at, and what it said and thought. A person watching the run reads your summary instead of the code. " +
	"Write plain English with no markdown. Say what the code is meant to do and what happened, never how it is written. Use only the " +
	"evidence; do not guess at what it does not show. The stretch is one part of a longer run: do not remark on where it starts or ends.";

const INSTRUCTIONS: Readonly<Record<Kind, string>> = {
	call:
		ABOUT +
		" This stretch is a single tool call, with the agent's last thought before it. Answer with `line`: one short sentence, at most 15 " +
		"words, on what the call does, or for a file it writes, what that code is meant to do. Say how it went only when its result shows it.",
	story:
		ABOUT +
		" Tell this stretch of the run's story in one short paragraph, two to four sentences: what the agent tried, what happened and what it " +
		"learned or changed. The objective the agent was given is there for context. Answer with `paragraph`.",
};

const FIELD: Readonly<Record<Kind, string>> = { call: "line", story: "paragraph" };

const MAX_OUTPUT_TOKENS: Readonly<Record<Kind, number>> = { call: 100, story: 500 };

/** The Responses request for a call or a story window: strict structured output (#150), thinking off. */
export const request = (kind: Kind, evidenceText: string, objective?: string) => {
	const context = objective ? `Objective:\n${objective}\n\n` : "";
	const schema = { type: "object", properties: { [FIELD[kind]]: { type: "string" } }, required: [FIELD[kind]], additionalProperties: false };

	return {
		model: MODEL,
		reasoning: { effort: "none" },
		store: false,
		max_output_tokens: MAX_OUTPUT_TOKENS[kind],
		instructions: INSTRUCTIONS[kind],
		input: [{ role: "user", content: [{ type: "input_text", text: `${context}Activity:\n${evidenceText}` }] }],
		text: { format: { type: "json_schema", name: kind, strict: true, schema } },
	} satisfies Json;
};

const LEGACY_STORY_INSTRUCTIONS =
	ABOUT +
	" Continue the story of the run with one short paragraph, two to four sentences: what the agent tried, what happened and what it " +
	"learned or changed. The previous paragraph, if any, is there for continuity; do not repeat it. Answer with `paragraph`.";

/** The request a story window had before 14b2eb1: the paragraph before it in, the objective out. */
const legacyStoryRequest = (evidenceText: string, previous: string | undefined) => {
	const body = request("story", evidenceText);
	const context = previous ? `Previous paragraph:\n${previous}\n\n` : "";

	return { ...body, instructions: LEGACY_STORY_INSTRUCTIONS, input: [{ role: "user", content: [{ type: "input_text", text: `${context}Activity:\n${evidenceText}` }] }] } satisfies Json;
};

/** A request body for the model, as `request` builds it. */
export type ModelRequest = ReturnType<typeof request>;

export const requestKey = (body: Json): string =>
	createHash("sha256")
		.update(pythonDumps(body, { sortKeys: true }))
		.digest("hex");

/** The most tokens a call can take, over-guessed from its size. */
const estimate = (body: ReturnType<typeof request>): number => Math.floor(pythonDumps(body).length / CHARS_PER_TOKEN) + body.max_output_tokens;

/** The text in a model's answer, which the schema shapes. */
const answerText = (kind: Kind, answer: Json): string | undefined => {
	const text = fieldOf(answer, FIELD[kind]);

	return Predicate.isString(text) ? text : undefined;
};

const Frozen = Schema.Struct({ kind: Schema.String, start: Schema.Number, end: Schema.Number, evidence: Schema.String });

const Attempt = Schema.Struct({ key: Schema.String, at: Schema.Number, inputTokens: Schema.Number, outputTokens: Schema.Number, estimated: Schema.Boolean, error: Schema.NullOr(Schema.String) });

type Attempt = typeof Attempt.Type;

/** A run's cache file. Caches written before call lines also hold `intent` windows, which nothing reads; those from before the Story dropped its links hold `links` in their windows, ignored. */
const Cache = Schema.Struct({ windows: Schema.Array(Frozen), answers: Schema.Record(Schema.String, Schema.Struct({ kind: Schema.String, answer: Schema.Json })), attempts: Schema.Array(Attempt) });

type Cache = typeof Cache.Type;

const decodeCache = Schema.decodeUnknownSync(Schema.fromJsonString(Cache));

const storyWindowsOf = (cache: Cache) => cache.windows.filter((one) => one.kind === "story").toSorted((a, b) => a.end - b.end);

/** The cache with each story window's answer from before 14b2eb1 also under its key now, so those windows are not asked again. The old keys chain: each held the paragraph before it, so the walk stops at the first window with no old answer. */
const withLegacyAnswers = (cache: Cache, objective: string | undefined): Cache => {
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
const reported = (attempt: Attempt): Attempt => (attempt.estimated ? { ...attempt, inputTokens: 0, outputTokens: 0 } : attempt);

const spent = (cache: Cache): number => cache.attempts.map(reported).reduce((sum, one) => sum + one.inputTokens + one.outputTokens, 0);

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
				const asked: Array<readonly [at: number, key: string, kind: Kind, body: ModelRequest]> = [];
				let pending = 0;
				const calls: Array<{ readonly call: string; readonly text: string }> = [];

				for (const call of line.calls) {
					const body = request("call", call.evidence);
					const key = requestKey(body);
					const text = Option.fromUndefinedOr(current.answers[key]).pipe(Option.flatMap((answer) => Option.fromUndefinedOr(answerText("call", answer.answer))));

					if (Option.isSome(text)) {
						calls.push({ call: call.id, text: text.value });
					} else {
						pending += 1;
						asked.push([call.at, key, "call", body]);
					}
				}

				const answered: Array<Summaries["stories"][number]> = [];
				const windows = storyWindowsOf(current);

				for (const window of windows) {
					const body = request("story", window.evidence, objective);
					const key = requestKey(body);
					const answer = current.answers[key];
					const text = answer === undefined ? undefined : answerText("story", answer.answer);

					if (text === undefined) {
						pending += 1;
						asked.push([window.end, key, "story", body]);
						continue;
					}

					answered.push({ start: window.start, end: window.end, text });
				}

				const bodies = asked.toSorted((a, b) => a[0] - b[0]).map(([, key, kind, body]) => [key, kind, body] as const);
				const first = bodies[0];
				const fits = first === undefined || spent(current) + estimate(first[2]) <= capTokens;
				const state = Option.isNone(model) ? "off" : fits ? "on" : "capped";
				const stories = state !== "on" || answered.length === windows.length ? answered : (published.get(run.id) ?? []);
				published.set(run.id, stories);
				const known = wanted.get(run.id);
				const error = known?.error ?? null;

				if (state === "on" && bodies.length > 0) {
					const asksNew = known === undefined || bodies.some(([key]) => !known.bodies.some(([seen]) => seen === key));

					wanted.set(run.id, { bodies, retryAt: asksNew ? 0 : known.retryAt, failures: asksNew ? 0 : known.failures, error });
					yield* Queue.offer(wake, undefined);
				} else {
					wanted.delete(run.id);
				}

				const counted = current.attempts.map(reported);
				const spend = { calls: counted.length, inputTokens: counted.reduce((sum, one) => sum + one.inputTokens, 0), outputTokens: counted.reduce((sum, one) => sum + one.outputTokens, 0) };

				return { state, model: MODEL, spend, capTokens, pending, error, calls, stories, storyProgress: { answered: answered.length, total: windows.length } };
			});

		const flightId = (run: string, key: string): string => `${run}/${key}`;

		/** The next call to make: the oldest wanted request not answered or in flight that fits under its run's cap, or how long to wait for one. */
		const next = (now: number): { readonly run: string; readonly key: string; readonly kind: Kind; readonly body: ModelRequest } | { readonly waitMs: number | undefined } => {
			for (const [run, one] of wanted) {
				if (one.retryAt > now) continue;
				const cache = load(run);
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
				const failuresBefore = wanted.get(chosen.run)?.failures;
				const [tried, answer] = yield* attempt(ask, chosen.key, chosen.kind, chosen.body, now);
				const cache = load(chosen.run);
				save(chosen.run, { ...cache, attempts: [...cache.attempts, tried], answers: answer === undefined ? cache.answers : { ...cache.answers, [chosen.key]: { kind: chosen.kind, answer } } });
				const one = wanted.get(chosen.run);

				if (one === undefined) return;
				one.error = tried.error;

				if (answer !== undefined) {
					one.failures = 0;

					return;
				}

				if (one.failures === failuresBefore) one.failures += 1;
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
