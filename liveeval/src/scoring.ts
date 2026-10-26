import type { Rcon } from "@lamo/tools/rcon";
import type { Effect } from "effect";
import type { Position, ReadFailure } from "./replies.ts";
import type { RecordJson } from "./run-record.ts";

/** How a run ended by its score. Python names them so in the run record's `verifier.end`. */
export type End = "done" | "stalled" | "overshot" | "answered" | "died";

export interface ReachScore {
	readonly start_distance: number | null;
	readonly min_distance: number | null;
	readonly final_distance: number | null;
	readonly last_progress_s: number;
	readonly falls: number;
	readonly stall_s: number;
}

/** The verifier's fields of the run record's `verifier` section. */
export interface ScoreFields {
	readonly done: boolean;
	readonly time_to_done_s: number | null;
	readonly milestones?: Readonly<Record<string, number>>;
	readonly reach?: ReachScore;
	readonly rewards?: Readonly<Record<string, number>>;
	readonly bench?: Readonly<Record<string, RecordJson>>;
}

/**
 * A run's score as it goes. The runner polls it every `pollS` seconds of play with the player's position, in seconds after the start, and
 * asks `end` at the same time whether that poll ended the run. Each poll answers the score after it; the score itself does not change.
 */
export interface Scoring {
	readonly pollS: number;
	readonly poll: (player: string, at: number, position: Position) => Effect.Effect<Scoring, ReadFailure, Rcon>;
	readonly end: (at: number) => End | undefined;
	readonly fields: ScoreFields;
}
