import { Rcon, type RconUnavailable } from "@lamo/tools/rcon";
import { Clock, Effect, FileSystem, type PlatformError, Ref } from "effect";
import { contentLines } from "@lamo/core/lines";
import { sum } from "@lamo/core/python-numbers";
import { parsePauseLine, type PauseLine } from "../../sandbox/src/records.ts";

export const FREEZE = "tick freeze";

export const UNFREEZE = "tick unfreeze";

/** A paused time, in seconds after the pauses started. */
export type Span = readonly [start: number, end: number];

export const pausedS = (spans: ReadonlyArray<Span>): number => sum(spans.map(([start, end]) => end - start));

/** `t` seconds after the start, less the time paused before it, a pause still going on (`since`) included: the time the agent could play. */
export const unpaused = (spans: ReadonlyArray<Span>, since: number | undefined, t: number): number => {
	const still: ReadonlyArray<Span> = since === undefined ? [] : [[since, t]];

	return t - sum([...spans, ...still].map(([start, end]) => Math.max(0.0, Math.min(t, end) - start)));
};

/** The refusals waited out (429 or 529) and the seconds waited, as the wait lines of a run's pause events file say. */
export type Waits = { readonly count: number; readonly waitS: number };

/** A stretch between two pause lines, by their `t` in epoch milliseconds. */
export type Stretch = readonly [start: number, end: number];

/**
 * What a run's pause lines say, read in order: the `t` the rate-limit wait still open began (its first `rate-limit-wait`; a `rate-limit-resume` ends it), the `t`
 * the control outage still open began (`control-lost`; a `control-regained` or `control-give-up` ends it), the finished stretches of each, and the waits.
 */
export interface PauseState {
	readonly waitingSince: number | undefined;
	readonly outSince: number | undefined;
	readonly rateLimit: ReadonlyArray<Stretch>;
	readonly control: ReadonlyArray<Stretch>;
	readonly waits: Waits;
}

export const NO_PAUSES: PauseState = { waitingSince: undefined, outSince: undefined, rateLimit: [], control: [], waits: { count: 0, waitS: 0 } };

const step = (state: PauseState, line: PauseLine): PauseState => {
	const t = Date.parse(line.t);

	switch (line.kind) {
		case "rate-limit-wait":
			return { ...state, waitingSince: state.waitingSince ?? t, waits: { count: state.waits.count + 1, waitS: state.waits.waitS + line.wait_ms / 1000 } };
		case "rate-limit-resume":
			return state.waitingSince === undefined ? state : { ...state, waitingSince: undefined, rateLimit: [...state.rateLimit, [state.waitingSince, t]] };
		case "control-lost":
			return { ...state, outSince: state.outSince ?? t };
		case "control-regained":
		case "control-give-up":
			return state.outSince === undefined ? state : { ...state, outSince: undefined, control: [...state.control, [state.outSince, t]] };
		default:
			return state;
	}
};

export const pausesAfter = (state: PauseState, lines: ReadonlyArray<PauseLine>): PauseState => lines.reduce(step, state);

/** The pause lines of `lines`; a line that is not a pause line this revision knows is left out. */
export const pauseLines = (lines: ReadonlyArray<string>): ReadonlyArray<PauseLine> =>
	lines.flatMap((line) => {
		const parsed = parsePauseLine(line);

		return parsed.isOk() ? [parsed.value] : [];
	});

interface Followed {
	readonly read: number;
	readonly lines: PauseState;
	readonly since: number | undefined;
	readonly spans: ReadonlyArray<Span>;
}

export interface Pauses {
	/** Reads the lines the agent wrote since the last poll and freezes or unfreezes the server when they leave it paused or not. */
	readonly poll: Effect.Effect<void, RconUnavailable | PlatformError.PlatformError, Rcon>;
	/** Whether the agent's lines, read to the end, leave a wait that never resumed. A run with one is not a valid score (#80). */
	readonly unresumed: Effect.Effect<boolean, PlatformError.PlatformError>;
	/** Unfreezes the server if it may be frozen. Every way a run ends runs it, over a new connection: the polling one may be cut. */
	readonly end: Effect.Effect<void, RconUnavailable, Rcon>;
	/** Seconds since the pauses started, less the paused time. */
	readonly played: Effect.Effect<number>;
	readonly pausedS: Effect.Effect<number>;
	/** The waits the lines read so far say. */
	readonly waits: Effect.Effect<Waits, PlatformError.PlatformError>;
}

const seconds = Effect.map(Clock.currentTimeMillis, (ms) => ms / 1000);

/**
 * The game stops while the agent waits out a model rate limit or is without control of the game: the agent writes `rate-limit-wait` and `rate-limit-resume`
 * lines, and `control-lost` and `control-regained` or `control-give-up` lines, to `events`, and the evaluator freezes the server's ticks while either is open.
 * `mark` puts the freeze into the run's world-change record before the server is frozen and takes it out after it is unfrozen, so a restore after a crash unfreezes it.
 */
export const followPauses = (events: string, mark: (frozen: boolean) => Effect.Effect<void>): Effect.Effect<Pauses, never, FileSystem.FileSystem> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const started = yield* seconds;
		const state = yield* Ref.make<Followed>({ read: 0, lines: NO_PAUSES, since: undefined, spans: [] });
		const elapsed = Effect.map(seconds, (now) => now - started);

		const follow = Effect.gen(function* () {
			const followed = yield* Ref.get(state);

			if (!(yield* fs.exists(events))) return followed;
			const text = (yield* fs.readFile(events)).subarray(followed.read);
			const whole = text.subarray(0, text.lastIndexOf(10) + 1);
			const lines = contentLines(new TextDecoder().decode(whole));
			const next = { ...followed, read: followed.read + whole.length, lines: pausesAfter(followed.lines, pauseLines(lines)) };

			yield* Ref.set(state, next);

			return next;
		});

		const end = Effect.gen(function* () {
			const { since } = yield* Ref.get(state);

			if (since === undefined) return;
			yield* Rcon.use((rcon) => rcon.command(UNFREEZE));
			yield* mark(false);
			const now = yield* elapsed;

			yield* Ref.update(state, (followed) => ({ ...followed, since: undefined, spans: [...followed.spans, [since, now] as const] }));
		});

		const poll = Effect.gen(function* () {
			const followed = yield* follow;

			if (followed.lines.waitingSince === undefined && followed.lines.outSince === undefined) return yield* end;

			if (followed.since !== undefined) return;
			yield* mark(true);
			const since = yield* elapsed;

			yield* Ref.update(state, (current) => ({ ...current, since }));
			yield* Rcon.use((rcon) => rcon.command(FREEZE));
		});

		const played = Effect.gen(function* () {
			const { spans, since } = yield* Ref.get(state);

			return unpaused(spans, since, yield* elapsed);
		});

		return {
			poll,
			unresumed: Effect.map(follow, (followed) => followed.lines.waitingSince !== undefined),
			waits: Effect.map(follow, (followed) => followed.lines.waits),
			end,
			played,
			pausedS: Effect.gen(function* () {
				const { spans, since } = yield* Ref.get(state);
				const now = yield* elapsed;

				return pausedS(since === undefined ? spans : [...spans, [since, now]]);
			}),
		};
	});
