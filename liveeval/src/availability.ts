import { Effect, FileSystem, Predicate, Schema } from "effect";
import { contentLines } from "@lamo/core/lines";
import { round } from "@lamo/core/python-numbers";
import type { PauseLine, RecordedManifest, TraceLine } from "../../sandbox/src/records.ts";
import { STATUS as OPTIONS_CHANGED } from "./client-options.ts";
import { NO_PAUSES, pauseLines, pausesAfter, type Waits } from "./pause.ts";
import { RecordUnreadable } from "./run-records.ts";
import { serverEvents } from "./telemetry.ts";

/** A stretch of wall-clock time, in epoch milliseconds. */
export type Span = readonly [start: number, end: number];

/**
 * When the agent could not act, from its run's records: the window of play, from the runtime's start to its post-run turn (or its end), and within it the
 * rate-limit pauses (the first wait to the resume; one never resumed lasts to the window's end), the control outages (`control-lost` to `control-regained` or `control-give-up`;
 * one still open lasts to the end), the client outages (a run of `ClientGone` or `Busy` `unready` failures with no answered request between them, from the first to the last)
 * and the model outages (from a main turn that failed with an error other than a rate limit or an abort to the start of the next answered main turn; one never
 * answered again lasts to the end).
 */
export interface Outages {
	readonly window: Span;
	readonly rateLimit: ReadonlyArray<Span>;
	readonly control: ReadonlyArray<Span>;
	readonly clientGone: ReadonlyArray<Span>;
	readonly modelError: ReadonlyArray<Span>;
}

/** A model error that is a rate limit: a refusal with status 429 or 529, as the error message of a turn says it. */
export const RATE_LIMITED = /^(429|529)\b|\bHTTP (429|529)\b|rate_limit_error|overloaded_error/;

/** Below this share of the unfrozen window available to the agent, a run is not a valid score. */
export const MIN_AVAILABLE_SHARE = 0.8;

const at = (iso: string): number => Date.parse(iso);

const merged = (spans: ReadonlyArray<Span>): ReadonlyArray<Span> =>
	spans
		.filter(([start, end]) => end > start)
		.toSorted((a, b) => a[0] - b[0])
		.reduce<Array<Span>>((out, span) => {
			const last = out.at(-1);

			if (last !== undefined && span[0] <= last[1]) out[out.length - 1] = [last[0], Math.max(last[1], span[1])];
			else out.push(span);

			return out;
		}, []);

const clipped = (spans: ReadonlyArray<Span>, [from, to]: Span): ReadonlyArray<Span> => merged(spans.map(([start, end]): Span => [Math.max(start, from), Math.min(end, to)]));

/** `spans` less `cut`, both merged. */
const without = (spans: ReadonlyArray<Span>, cut: ReadonlyArray<Span>): ReadonlyArray<Span> =>
	merged(spans).flatMap(([start, end]) => {
		const left: Array<Span> = [];
		let from = start;

		for (const [cutStart, cutEnd] of merged(cut)) {
			if (cutEnd <= from || cutStart >= end) continue;

			if (cutStart > from) left.push([from, cutStart]);
			from = Math.max(from, cutEnd);
		}

		if (from < end) left.push([from, end]);

		return left;
	});

const seconds = (spans: ReadonlyArray<Span>): number => merged(spans).reduce((total, [start, end]) => total + (end - start) / 1000, 0);

/** The finished stretches and the one still open (`since`), which lasts to `end`. */
const upTo = (stretches: ReadonlyArray<Span>, since: number | undefined, end: number): ReadonlyArray<Span> => (since === undefined ? stretches : [...stretches, [since, end]]);

/** A request the client could not take: it was gone, or could not take input for a moment (`Busy`, `unready`). */
const clientGone = (line: TraceLine): boolean =>
	(line.kind === "game-action" && line.status === "error" && (line.attrs["error"] === "ClientGone" || (line.attrs["error"] === "Busy" && line.attrs["reason"] === "unready"))) ||
	(line.kind === "event" && line.name === "observe" && line.status === "refused" && line.attrs["code"] === "client-gone");

const answered = (line: TraceLine): boolean => (line.kind === "game-action" || line.kind === "observation") && line.status === "ok";

const clientGoneSpans = (trace: ReadonlyArray<TraceLine>): ReadonlyArray<Span> => {
	const spans: Array<Span> = [];
	let open: Span | undefined;

	for (const line of trace.filter((each) => clientGone(each) || answered(each)).toSorted((a, b) => at(a.start) - at(b.start))) {
		if (answered(line)) {
			if (open !== undefined) spans.push(open);
			open = undefined;
			continue;
		}

		const end = at(line.end ?? line.start);

		open = open === undefined ? [at(line.start), end] : [open[0], Math.max(open[1], end)];
	}

	return open === undefined ? spans : [...spans, open];
};

const mainTurn = (line: TraceLine): boolean => line.kind === "turn" && line.name === "main";

const modelFailed = (line: TraceLine): boolean =>
	mainTurn(line) && line.status === "error" && line.attrs["stopReason"] !== "aborted" && !(Predicate.isString(line.attrs["error"]) && RATE_LIMITED.test(line.attrs["error"]));

const modelAnswered = (line: TraceLine): boolean => mainTurn(line) && line.status === "ok";

/** The model outages of `trace`: each from a failed main turn to the start of the next answered one; one never answered again lasts to `end`. */
const modelErrorSpans = (trace: ReadonlyArray<TraceLine>, end: number): ReadonlyArray<Span> => {
	const spans: Array<Span> = [];
	let open: number | undefined;

	for (const line of trace.filter((each) => modelFailed(each) || modelAnswered(each)).toSorted((a, b) => at(a.start) - at(b.start))) {
		if (modelFailed(line)) open ??= at(line.start);
		else if (open !== undefined) {
			spans.push([open, at(line.start)]);
			open = undefined;
		}
	}

	return open === undefined ? spans : [...spans, [open, end]];
};

/** The outages of a run from its manifest, trace and pause lines (`Outages`). */
export const outagesOf = (manifest: RecordedManifest, trace: ReadonlyArray<TraceLine>, pauses: ReadonlyArray<PauseLine>): Outages => {
	const start = at(manifest.startedAt);
	const postRun = trace.find((line) => line.kind === "phase" && line.name === "post-run")?.start;
	const last = trace.reduce((latest, line) => Math.max(latest, at(line.end ?? line.start)), start);
	const end = postRun === undefined ? (manifest.endedAt === null ? last : at(manifest.endedAt)) : at(postRun);

	const read = pausesAfter(NO_PAUSES, pauses);

	return {
		window: [start, Math.max(start, end)],
		rateLimit: upTo(read.rateLimit, read.waitingSince, end),
		control: upTo(read.control, read.outSince, end),
		clientGone: clientGoneSpans(trace),
		modelError: modelErrorSpans(trace, end),
	};
};

/**
 * What an agent's records say of when it could not act: its outages, the rate-limit waits before its post-run turn (the refusals waited out and the seconds
 * waited), and whether a rate-limit wait was still open when play ended, as `pause.ts` judges it while the run plays.
 */
export interface AgentPauses {
	readonly outages: Outages;
	readonly waits: Waits;
	readonly unresumed: boolean;
}

/**
 * `AgentPauses` from the agent's manifest, trace and pause events file (none when it has none). A line of that file that is not a pause line this revision knows
 * is left out, as the evaluator following the file live leaves it out (`pause.ts`).
 */
export const agentPauses = (manifest: RecordedManifest, trace: ReadonlyArray<TraceLine>, pauseFile: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const lines = (yield* fs.exists(pauseFile)) ? contentLines(yield* fs.readFileString(pauseFile)) : [];

		const pauses = pauseLines(lines);
		const outages = outagesOf(manifest, trace, pauses);

		const inPlay = pausesAfter(
			NO_PAUSES,
			pauses.filter((pause) => at(pause.t) < outages.window[1]),
		);

		return { outages, waits: inPlay.waits, unresumed: inPlay.waitingSince !== undefined } satisfies AgentPauses;
	}).pipe(Effect.catchTag("PlatformError", (error) => Effect.fail(new RecordUnreadable({ path: pauseFile, reason: error.message }))));

/**
 * The run record's `validity.availability`: the window of play in seconds; `out_s`, each kind of outage outside the time the game was frozen, which is the
 * rate-limit pauses and control outages of a run alone (`pause.ts`; the record's `validity.paused_s`) and nothing in a team run, whose game plays on; and
 * `available_share`, the share of the unfrozen window with no outage.
 */
export interface Availability {
	readonly window_s: number;
	readonly out_s: { readonly rate_limit: number; readonly control: number; readonly client_gone: number; readonly model_error: number };
	readonly available_share: number;
}

/** The part of the window a run alone has the game frozen: its rate-limit pauses and control outages. */
const frozenSpans = (outages: Outages): ReadonlyArray<Span> => clipped([...outages.rateLimit, ...outages.control], outages.window);

/** The seconds a run alone had the game frozen, as its records say; for a run whose evaluator did not measure it (`rescore`). */
export const frozenS = (outages: Outages): number => round(seconds(frozenSpans(outages)), 1);

export const availabilityOf = (outages: Outages, frozen: boolean): Availability => {
	const window = [outages.window];
	const paused = frozen ? frozenSpans(outages) : [];
	const outside = (spans: ReadonlyArray<Span>): ReadonlyArray<Span> => without(clipped(spans, outages.window), paused);
	const played = seconds(without(window, paused));
	const lost = (spans: ReadonlyArray<Span>): number => round(seconds(outside(spans)), 1);
	const available = seconds(without(without(window, paused), [outages.rateLimit, outages.control, outages.clientGone, outages.modelError].flatMap(outside)));

	return {
		window_s: round(seconds(window), 1),
		out_s: { rate_limit: lost(outages.rateLimit), control: lost(outages.control), client_gone: lost(outages.clientGone), model_error: lost(outages.modelError) },
		available_share: played === 0 ? 0 : round(available / played, 3),
	};
};

/**
 * Whether the server's telemetry, the text of a run's `server.jsonl`, first saw `player` outside `world`, the task's world; false for a task that names none and
 * when no tick of the player was recorded (#255). It reads only as far as that first tick.
 */
export const startedOffWorld = (telemetry: string, player: string, world: string | undefined): boolean => {
	if (world === undefined) return false;

	for (const line of contentLines(telemetry)) {
		const [event] = serverEvents(line);

		if (event?.type === "tick" && event.player === player) return Predicate.isString(event["world"]) && event["world"] !== world;
	}

	return false;
};

/** The status of a run's `recordings.server` when the telemetry plugin dropped events or failed to write them. */
export const LOSSY_TELEMETRY = "lossy";

/** Whether a run's server telemetry, its `recordings.server`, lost events, so what validity reads of it cannot be trusted. */
export const telemetryLost = (server: Schema.JsonObject | null): boolean => server?.["status"] === LOSSY_TELEMETRY;

/** A run's `recordings.server`, written beside its `server.jsonl` once the plugin's run stops: the telemetry itself does not say that events are missing, and a failed record has no recordings. */
export const SERVER_RECORDING = "server-recording.json";

/** The `recordings.server` kept in `dir`; null for a run that recorded no telemetry or from before it was kept, whose losses are then unknown. */
export const serverRecordingIn = (dir: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = `${dir}/${SERVER_RECORDING}`;

		return (yield* fs.exists(path)) ? yield* fs.readFileString(path).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.JsonObject)))) : null;
	});

/** The text of the `server.jsonl` in `dir`; empty when the run recorded none. */
export const serverTelemetryIn = (dir: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = `${dir}/server.jsonl`;

		return (yield* fs.exists(path)) ? yield* fs.readFileString(path) : "";
	});

/**
 * What a run's validity is judged on. `availability` and `inputsApplied` are an agent's; a human's run has neither. `telemetryLost`: the server's telemetry lost events.
 * `offWorld`: the player started outside the task's world (#255).
 */
export interface Signals {
	readonly optionsChanged: ReadonlyArray<string>;
	readonly telemetryLost: boolean;
	readonly offWorld: boolean;
	readonly rateLimitedCalls: number;
	readonly agentOutcome: string | null;
	readonly unresumed: boolean;
	readonly availability?: Availability;
	readonly inputsApplied?: number;
}

/**
 * The run's `validity.status`, one rule for runs alone and team runs: `options-changed` when the client's guarded settings changed, `telemetry-lost` when the
 * server's telemetry lost events, `off-world` when the player started outside the task's world, `rate-limited` when a model call
 * was given up on or a wait never resumed, `unavailable` when less than MIN_AVAILABLE_SHARE of the unfrozen window was free of outages, `no-play` when the agent applied
 * no input, else `ok`.
 */
export const statusOf = (signals: Signals): string => {
	if (signals.optionsChanged.length > 0) return OPTIONS_CHANGED;

	if (signals.telemetryLost) return "telemetry-lost";

	if (signals.offWorld) return "off-world";

	if (signals.rateLimitedCalls > 0 || signals.agentOutcome === "rate-limited" || signals.unresumed) return "rate-limited";

	if (signals.availability !== undefined && signals.availability.available_share < MIN_AVAILABLE_SHARE) return "unavailable";

	return signals.inputsApplied === 0 ? "no-play" : "ok";
};
