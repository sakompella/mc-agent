import type { Rcon } from "@lamo/tools/rcon";
import { Effect } from "effect";
import { round } from "@lamo/core/python-numbers";
import { countItem, hasAdvancement, type ReadFailure } from "./replies.ts";
import { digest } from "./run-record.ts";
import type { Scoring } from "./scoring.ts";
import { type Milestone, MILESTONES, type Task } from "./tasks.ts";

export const POLL_S = 1.0;

/** Bump when how a milestone is seen changes; the poll and the milestones table are in the digest already. */
const VERIFIER_REVISION = 1;

export const VERIFIER = `early_game-${digest([VERIFIER_REVISION, POLL_S, MILESTONES.map(({ name, item, advancement }) => ({ name, item, advancement }))])}`;

/** When each milestone was first seen, in seconds after the start. */
export type Seen = Readonly<Record<string, number>>;

const reached = (player: string, milestone: Milestone): Effect.Effect<boolean, ReadFailure, Rcon> =>
	Effect.flatMap(countItem(player, milestone.item), (count) => (count > 0 || milestone.advancement === null ? Effect.succeed(count > 0) : hasAdvancement(player, milestone.advancement)));

/** `seen` with each milestone the player has now that it had not shown before, at `at`. */
export const seeMilestones = (player: string, seen: Seen, at: number): Effect.Effect<Seen, ReadFailure, Rcon> =>
	Effect.reduce(
		MILESTONES,
		() => seen,
		(sofar, milestone) => (milestone.name in sofar ? Effect.succeed(sofar) : Effect.map(reached(player, milestone), (has) => (has ? { ...sofar, [milestone.name]: round(at, 1) } : sofar))),
	);

/** An early-game task's score: done at its goal, never stalled. */
export const milestones = (task: Task, seen: Seen = {}): Scoring => {
	const done = task.goal.name in seen;

	return {
		pollS: POLL_S,
		poll: (player, at) => Effect.map(seeMilestones(player, seen, at), (next) => milestones(task, next)),
		end: () => (done ? "done" : undefined),
		fields: { done, time_to_done_s: seen[task.goal.name] ?? null, milestones: seen },
	};
};
