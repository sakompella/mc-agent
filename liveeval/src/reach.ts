import { Effect } from "effect";
import { round } from "@lamo/core/python-numbers";
import { digest } from "./run-record.ts";
import { backOnGround, fell, groundY, type Scene, target } from "./scene.ts";
import type { Scoring } from "./scoring.ts";

export const POLL_S = 0.2;

/** Blocks from the gold's centre: the "reached" that scene layouts are drawn for. */
const REACHED_WITHIN = 2.5;

const ARRIVAL_HOLD_S = 1.0;

/** Long enough for the agent to read its SDK and write a first program before it moves. */
export const STALL_S = 60.0;

/** Bump when how arrival, progress or a fall is seen changes. */
const VERIFIER_REVISION = 2;

/** Walk to the gold block of a `cliff_ledge` scene. */
export interface ReachTask {
	readonly name: "reach";
	readonly objective: string;
	readonly seconds: number;
	readonly stallS: number;
}

export const reachTask = (stallS: number = STALL_S): ReachTask => ({ name: "reach", objective: "Walk to the gold block.", seconds: 180, stallS });

export const verifierOf = (task: ReachTask): string => `reach-${digest([VERIFIER_REVISION, POLL_S, REACHED_WITHIN, ARRIVAL_HOLD_S, task.stallS])}`;

interface Walked {
	readonly first: number;
	readonly least: number;
	readonly last: number;
}

interface Progress {
	/** Ground-plane distances to the gold's centre, none before the first sample. */
	readonly walked: Walked | undefined;
	/** The least distance to the gold's top face so far, and when it was reached. */
	readonly best: number;
	readonly progressS: number;
	readonly arrivingS: number | undefined;
	readonly arrivedS: number | undefined;
	readonly falls: number;
	readonly down: boolean;
}

const START: Progress = { walked: undefined, best: Infinity, progressS: 0.0, arrivingS: undefined, arrivedS: undefined, falls: 0, down: false };

/**
 * Done once the feet stay at ground level within REACHED_WITHIN of the gold's centre for ARRIVAL_HOLD_S, at the first sample of that stay.
 * Progress is a new least distance to the centre of the gold's top face; none for `stallS` seconds of play ends the run as stalled. A fall
 * is a drop more than 1.5 blocks below the ground until the feet are back at ground level.
 */
export const reach = (scene: Scene, task: ReachTask, progress: Progress = START): Scoring => {
	const { walked, arrivedS } = progress;

	return {
		pollS: POLL_S,
		poll: (_player, at, [x, y, z]) => {
			const [tx, tz] = target(scene);
			const distance = Math.hypot(x - tx, z - tz);
			const toTop = Math.hypot(x - tx, y - groundY(scene), z - tz);
			const better = toTop < progress.best;
			const falling = fell(scene, y) || (progress.down && !backOnGround(scene, y));
			const arriving = distance <= REACHED_WITHIN && backOnGround(scene, y) ? (progress.arrivingS ?? at) : undefined;
			const arrived = progress.arrivedS ?? (arriving !== undefined && at - arriving >= ARRIVAL_HOLD_S ? arriving : undefined);

			return Effect.succeed(
				reach(scene, task, {
					walked: walked === undefined ? { first: distance, least: distance, last: distance } : { first: walked.first, least: Math.min(walked.least, distance), last: distance },
					best: better ? toTop : progress.best,
					progressS: better ? at : progress.progressS,
					arrivingS: arriving,
					arrivedS: arrived,
					falls: progress.falls + (falling && !progress.down ? 1 : 0),
					down: falling,
				}),
			);
		},
		end: (at) => {
			if (arrivedS !== undefined) return "done";

			return at - progress.progressS >= task.stallS ? "stalled" : undefined;
		},
		fields: {
			done: arrivedS !== undefined,
			time_to_done_s: arrivedS === undefined ? null : round(arrivedS, 1),
			milestones: {},
			reach: {
				start_distance: walked === undefined ? null : round(walked.first, 1),
				min_distance: walked === undefined ? null : round(walked.least, 1),
				final_distance: walked === undefined ? null : round(walked.last, 1),
				last_progress_s: round(progress.progressS, 1),
				falls: progress.falls,
				stall_s: task.stallS,
			},
		},
	};
};
