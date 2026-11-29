import { Rcon, type RconUnavailable } from "@lamo/tools/rcon";
import { Clock, Effect, FileSystem, type PlatformError, Ref } from "effect";
import { contentLines } from "@lamo/core/lines";
import { sum } from "@lamo/core/python-numbers";
import { parsePauseLine } from "../../sandbox/src/records.ts";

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

/** Whether the agent is waiting out a rate limit after `lines` of its pause events file. A line that is not a pause line changes nothing. */
export const waitingAfter = (waiting: boolean, lines: ReadonlyArray<string>): boolean =>
	lines.reduce((sofar, line) => {
		const parsed = parsePauseLine(line);
		const kind = parsed.isOk() ? parsed.value.kind : undefined;

		if (kind === "rate-limit-wait") return true;

		return kind === "rate-limit-resume" ? false : sofar;
	}, waiting);

/** Whether the agent is without control of the game after `lines` of its pause events file: from a `control-lost` up to the `control-regained` or `control-give-up` after it. */
export const outAfter = (out: boolean, lines: ReadonlyArray<string>): boolean =>
	lines.reduce((sofar, line) => {
		const parsed = parsePauseLine(line);
		const kind = parsed.isOk() ? parsed.value.kind : undefined;

		if (kind === "control-lost") return true;

		return kind === "control-regained" || kind === "control-give-up" ? false : sofar;
	}, out);

/** The refusals waited out (429 or 529) and the seconds waited, as the wait lines of a run's pause events file say. */
export type Waits = { readonly count: number; readonly waitS: number };

/** `waits` and the wait lines of `lines`. */
export const waitsAfter = (waits: Waits, lines: ReadonlyArray<string>): Waits =>
	lines.reduce((sofar, line) => {
		const parsed = parsePauseLine(line);

		return parsed.isOk() && parsed.value.kind === "rate-limit-wait" ? { count: sofar.count + 1, waitS: sofar.waitS + parsed.value.wait_ms / 1000 } : sofar;
	}, waits);

interface Followed {
	readonly read: number;
	readonly waiting: boolean;
	readonly out: boolean;
	readonly waits: Waits;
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
		const state = yield* Ref.make<Followed>({ read: 0, waiting: false, out: false, waits: { count: 0, waitS: 0 }, since: undefined, spans: [] });
		const elapsed = Effect.map(seconds, (now) => now - started);

		const follow = Effect.gen(function* () {
			const followed = yield* Ref.get(state);

			if (!(yield* fs.exists(events))) return followed;
			const text = (yield* fs.readFile(events)).subarray(followed.read);
			const whole = text.subarray(0, text.lastIndexOf(10) + 1);
			const lines = contentLines(new TextDecoder().decode(whole));
			const next = { ...followed, read: followed.read + whole.length, waiting: waitingAfter(followed.waiting, lines), out: outAfter(followed.out, lines), waits: waitsAfter(followed.waits, lines) };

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

			if (!followed.waiting && !followed.out) return yield* end;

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
			unresumed: Effect.map(follow, (followed) => followed.waiting),
			waits: Effect.map(follow, (followed) => followed.waits),
			end,
			played,
			pausedS: Effect.gen(function* () {
				const { spans, since } = yield* Ref.get(state);
				const now = yield* elapsed;

				return pausedS(since === undefined ? spans : [...spans, [since, now]]);
			}),
		};
	});
