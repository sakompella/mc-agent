import { Effect, FileSystem, Predicate } from "effect";
import { contentLines } from "@lamo/core/lines";
import { round } from "@lamo/core/python-numbers";
import { parsePauseLine, type PauseLine, type RecordedManifest, type TraceLine } from "../../sandbox/src/records.ts";
import { STATUS as OPTIONS_CHANGED } from "./client-options.ts";
import { type Waits, waitingAfter, waitsAfter } from "./pause.ts";
import { RecordUnreadable } from "./run-records.ts";
import { type ServerEvent, serverEvents } from "./telemetry.ts";

/** A stretch of wall-clock time, in epoch milliseconds. */
export type Span = readonly [start: number, end: number];

/**
 * When the agent could not act, from its run's records: the window of play, from the runtime's start to its post-run turn (or its end), and within it the
 * rate-limit pauses (the first wait to the resume; one never resumed lasts to the window's end), the control outages (`control-lost` to `control-regained`;
 * one never regained lasts to the end) and the client outages (a run of `ClientGone` failures with no answered request between them, from the first to the last).
 */
export interface Outages {
	readonly window: Span;
	readonly rateLimit: ReadonlyArray<Span>;
	readonly control: ReadonlyArray<Span>;
	readonly clientGone: ReadonlyArray<Span>;
}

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

/** The spans between an opening line and the closing one after it, by `t`; one still open at the end lasts to `end`. */
const pairedSpans = (lines: ReadonlyArray<PauseLine>, opens: PauseLine["kind"], closes: PauseLine["kind"], end: number): ReadonlyArray<Span> => {
	const spans: Array<Span> = [];
	let open: number | undefined;

	for (const line of lines) {
		if (line.kind === opens && open === undefined) open = at(line.t);

		if (line.kind === closes && open !== undefined) {
			spans.push([open, at(line.t)]);
			open = undefined;
		}
	}

	return open === undefined ? spans : [...spans, [open, end]];
};

const clientGone = (line: TraceLine): boolean =>
	(line.kind === "game-action" && line.status === "error" && line.attrs["error"] === "ClientGone") ||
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

/** The outages of a run from its manifest, trace and pause lines (`Outages`). */
export const outagesOf = (manifest: RecordedManifest, trace: ReadonlyArray<TraceLine>, pauses: ReadonlyArray<PauseLine>): Outages => {
	const start = at(manifest.startedAt);
	const postRun = trace.find((line) => line.kind === "phase" && line.name === "post-run")?.start;
	const last = trace.reduce((latest, line) => Math.max(latest, at(line.end ?? line.start)), start);
	const end = postRun === undefined ? (manifest.endedAt === null ? last : at(manifest.endedAt)) : at(postRun);

	return {
		window: [start, Math.max(start, end)],
		rateLimit: pairedSpans(pauses, "rate-limit-wait", "rate-limit-resume", end),
		control: pairedSpans(pauses, "control-lost", "control-regained", end),
		clientGone: clientGoneSpans(trace),
	};
};

/** What an agent's records say of when it could not act: its outages, and the rate-limit waits its pause lines count before its post-run turn and whether the last of them never resumed (`pause.ts`). */
export interface AgentPauses {
	readonly outages: Outages;
	readonly waits: Waits;
	readonly unresumed: boolean;
}

/** `AgentPauses` from the agent's manifest, trace and pause events file (none when it has none). A line of that file that is not a pause line fails, naming the file. */
export const agentPauses = (manifest: RecordedManifest, trace: ReadonlyArray<TraceLine>, pauseFile: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const lines = (yield* fs.exists(pauseFile)) ? contentLines(yield* fs.readFileString(pauseFile)) : [];

		const pauses = yield* Effect.forEach(lines, (line, index) => {
			const parsed = parsePauseLine(line);

			return parsed.isOk() ? Effect.succeed(parsed.value) : Effect.fail(new RecordUnreadable({ path: pauseFile, reason: `line ${index + 1}: ${parsed.error.message}` }));
		});

		const outages = outagesOf(manifest, trace, pauses);

		const played = lines.filter((_, index) => {
			const pause = pauses[index];

			return pause !== undefined && at(pause.t) < outages.window[1];
		});

		return { outages, waits: waitsAfter({ count: 0, waitS: 0 }, played), unresumed: waitingAfter(false, played) } satisfies AgentPauses;
	}).pipe(Effect.catchTag("PlatformError", (error) => Effect.fail(new RecordUnreadable({ path: pauseFile, reason: error.message }))));

/**
 * The run record's `validity.availability`: the window of play in seconds; `paused_s`, the part of it the game was frozen, which is the rate-limit pauses and
 * control outages of a run alone (`pause.ts`) and nothing in a team run, whose game plays on; `out_s`, each kind of outage outside the frozen time; and
 * `available_share`, the share of the unfrozen window with no outage.
 */
export interface Availability {
	readonly window_s: number;
	readonly paused_s: number;
	readonly out_s: { readonly rate_limit: number; readonly control: number; readonly client_gone: number };
	readonly available_share: number;
}

export const availabilityOf = (outages: Outages, frozen: boolean): Availability => {
	const window = [outages.window];
	const paused = frozen ? clipped([...outages.rateLimit, ...outages.control], outages.window) : [];
	const outside = (spans: ReadonlyArray<Span>): ReadonlyArray<Span> => without(clipped(spans, outages.window), paused);
	const played = seconds(without(window, paused));
	const available = seconds(without(without(window, paused), [...outside(outages.rateLimit), ...outside(outages.control), ...outside(outages.clientGone)]));

	return {
		window_s: round(seconds(window), 1),
		paused_s: round(seconds(paused), 1),
		out_s: { rate_limit: round(seconds(outside(outages.rateLimit)), 1), control: round(seconds(outside(outages.control)), 1), client_gone: round(seconds(outside(outages.clientGone)), 1) },
		available_share: played === 0 ? 0 : round(available / played, 3),
	};
};

/** Whether the server's telemetry first saw `player` outside `world`, the task's world; false for a task that names none and when no tick of the player was recorded (#255). */
export const startedOffWorld = (events: ReadonlyArray<ServerEvent>, player: string, world: string | undefined): boolean => {
	const first = events.find((event) => event.type === "tick" && event.player === player)?.["world"];

	return world !== undefined && Predicate.isString(first) && first !== world;
};

/** The events of the `server.jsonl` in `dir`; none when the run recorded none. */
export const serverEventsIn = (dir: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		return serverEvents(yield* fs.readFileString(`${dir}/server.jsonl`));
	}).pipe(Effect.orElseSucceed((): ReadonlyArray<ServerEvent> => []));

/** What a run's validity is judged on. `availability` and `inputsApplied` are an agent's; a human's run has neither. `offWorld`: the player started outside the task's world (#255). */
export interface Signals {
	readonly optionsChanged: ReadonlyArray<string>;
	readonly offWorld: boolean;
	readonly rateLimitedCalls: number;
	readonly agentOutcome: string | null;
	readonly unresumed: boolean;
	readonly availability?: Availability;
	readonly inputsApplied?: number;
}

/**
 * The run's `validity.status`, one rule for runs alone and team runs: `options-changed` when the client's guarded settings changed, `off-world` when the player
 * started outside the task's world, `rate-limited` when a model call
 * was given up on or a wait never resumed, `unavailable` when less than MIN_AVAILABLE_SHARE of the unfrozen window was free of outages, `no-play` when the agent applied
 * no input, else `ok`.
 */
export const statusOf = (signals: Signals): string => {
	if (signals.optionsChanged.length > 0) return OPTIONS_CHANGED;

	if (signals.offWorld) return "off-world";

	if (signals.rateLimitedCalls > 0 || signals.agentOutcome === "rate-limited" || signals.unresumed) return "rate-limited";

	if (signals.availability !== undefined && signals.availability.available_share < MIN_AVAILABLE_SHARE) return "unavailable";

	return signals.inputsApplied === 0 ? "no-play" : "ok";
};
