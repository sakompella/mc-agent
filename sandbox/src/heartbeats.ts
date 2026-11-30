import { Result } from "better-result";
import type { PendingHeartbeat } from "../../mcsdk/src/public-broker.ts";
import { HEARTBEAT_LIMITS } from "../../mcsdk/src/heartbeat.ts";
import type { Clock } from "./bridge/clock.ts";
import { playTime } from "./bridge/play-time.ts";
import type { RunPause } from "./run-pause.ts";

/** One firing of heartbeat `id`, its `count`th, at `time` (UTC): `everyMs` is its period when it repeats, null for a one-shot; `note` is what it was set with. */
export type HeartbeatFired = { id: string; everyMs: number | null; note: string | null; time: string; count: number };

/** Hears each firing, and how many one-shot heartbeats are pending: at once, and again each time one is set, fires or is cancelled. */
export type HeartbeatListener = { fired(beat: HeartbeatFired): void; pending(oneShots: number): void };

/** Why a heartbeat was not set: `HEARTBEAT_LIMITS.pending` are pending already, or the heartbeats have ended with the run. */
export type HeartbeatRefusal = "full" | "ended";

/**
 * The run's heartbeats: wake-ups of the main conversation that its programs set (`heartbeat` requests). A heartbeat fires once after `ms` of play, or with `every`
 * each `ms` until it is cancelled; time the run is paused does not count. Ids are `h1`, `h2`, ... in the order they were set. One listener at a time; null stops it.
 * `end` cancels every heartbeat and refuses new ones, for the end of the run.
 */
export type Heartbeats = {
	set(args: { ms: number; every: boolean; note: string | null }): Result<{ id: string }, HeartbeatRefusal>;
	list(): PendingHeartbeat[];
	cancel(id: string): boolean;
	listen(hear: HeartbeatListener | null): void;
	end(): void;
};

type Beat = { id: string; ms: number; every: boolean; note: string | null; count: number; limit: ReturnType<typeof playTime> };

export const openHeartbeats = (clock: Clock, pause: Pick<RunPause, "paused" | "listen">): Heartbeats => {
	const beats = new Map<string, Beat>();
	let made = 0;
	let ended = false;
	let hear: HeartbeatListener | null = null;

	const oneShots = (): number => [...beats.values()].filter((beat) => !beat.every).length;

	const start = (ms: number, end: () => void): Beat["limit"] => {
		const limit = playTime(ms, clock, end);

		if (pause.paused()) limit.pause();
		limit.start();

		return limit;
	};

	const fire = (beat: Beat): void => {
		beat.count += 1;

		if (beat.every) beat.limit = start(beat.ms, () => fire(beat));
		else beats.delete(beat.id);
		hear?.fired({ id: beat.id, everyMs: beat.every ? beat.ms : null, note: beat.note, time: new Date().toISOString(), count: beat.count });

		if (!beat.every) hear?.pending(oneShots());
	};

	const unlisten = pause.listen((paused) => {
		for (const { limit } of beats.values()) {
			if (paused) limit.pause();
			else limit.resume();
		}
	});

	return {
		set: ({ ms, every, note }) => {
			if (ended) return Result.err("ended");

			if (beats.size >= HEARTBEAT_LIMITS.pending) return Result.err("full");
			const beat: Beat = { id: `h${++made}`, ms, every, note, count: 0, limit: start(ms, () => fire(beat)) };

			beats.set(beat.id, beat);

			if (!every) hear?.pending(oneShots());

			return Result.ok({ id: beat.id });
		},
		list: () => [...beats.values()].map(({ id, every, ms, note, limit }) => ({ id, every, ms, leftMs: ms - limit.playedMs(), note })),
		cancel: (id) => {
			const beat = beats.get(id);

			if (beat === undefined) return false;
			beat.limit.pause();
			beats.delete(id);

			if (!beat.every) hear?.pending(oneShots());

			return true;
		},
		listen: (next) => {
			hear = next;
			hear?.pending(oneShots());
		},
		end: () => {
			ended = true;
			unlisten();

			for (const beat of beats.values()) beat.limit.pause();
			beats.clear();
		},
	};
};
