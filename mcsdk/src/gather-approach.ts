import { isHazard } from "./hazards.ts";
import { mineStep } from "./mining.ts";
import { heldStep, seenOf, type StepFacts } from "./steps.ts";
import { ahead, bearing, budget, candidates, type GatherRun, inReach, type Sighted, leavesAhead, next, take, turn, watch } from "./gather-run.ts";
import type { Observation } from "./public.ts";
import type { Skipped } from "./public-bot.ts";

/** How long one walk toward a block lasts before the frame is looked at again, and how many such walks one block gets. */
const BURST_MS = 1500;

const MAX_BURSTS = 12;

/** How far a walk of a given length takes the player, from the game's walking speed of 4.3 blocks a second, so that a block `n` blocks off is walked toward in bursts that stop a block short of it, where the camera is aimed again. */
const WALK_MS_PER_BLOCK = 230;

const MIN_BURST_MS = 250;

/** How many walks in a row may leave the block no nearer before it is given up. */
const STALL_BURSTS = 3;

/** The looks, in degrees of pitch from the last, with which a block that is near but not under the crosshair is searched for, down first because a trunk's foot is where the reach is, then up past 60° for the logs of a trunk the foot of which is gone. */
const SWEEP_PITCHES = [15, 15, 15, 15, -75, -15, -15, -15, -15] as const;

/** How long the leaves on the line to a block are mined at once, and how many times in a row leaves are cleared before the block is given up. */
const LEAVES_MS = 5000;

const MAX_LEAF_CLEARS = 6;

export type Approach = { kind: "reached" } | { kind: "stopped" } | { kind: "gave-up"; reason: Skipped["reason"]; at?: number };

/** What an approach keeps from one walk to the next: the nearest the block has been, how many walks in a row left it no nearer, whether the next walk jumps, and the bearing of the block walked toward. */
type Progress = { nearest: number; stalls: number; jumping: boolean; at: number | undefined };

/** The block a walk heads for, `surface` (none when the crosshair is on one already), and its distance in blocks if known. */
type Toward = { kind: "toward"; surface: Sighted | undefined; distance: number | undefined };

/** Breaks the leaves on the line to the block, with the crosshair on each as it breaks, until the crosshair is on something else or the run ends; false when the run ended. */
const clearLeaves = async (run: GatherRun): Promise<boolean> => {
	for (let clears = 0; clears < MAX_LEAF_CLEARS && leavesAhead(run, run.now); clears++) {
		const mined = await take(run, await mineStep(run.kit, { maxMs: budget(run, LEAVES_MS), pickupMs: 0, guards: run.guards, signal: run.signal }));

		if (mined === null) return false;

		if (mined.isErr()) return true;
		run.leaves += 1;

		if ((await watch(run)) === null) return false;
		run.last = seenOf(run.now);
	}

	return true;
};

/** Pitches the camera, down first, until a block of `id` is within reach under the crosshair: where a trunk's foot is. */
const sweep = async (run: GatherRun): Promise<boolean> => {
	for (const pitch of SWEEP_PITCHES) {
		if (!(await turn(run, { yaw: 0, pitch }))) return false;
		const seen = await next(run);

		if (seen === null) return false;

		if (inReach(seen, run.id)) return true;
	}

	return false;
};

/** Notes `distance` in `progress`: false once the block has been no nearer for `STALL_BURSTS` walks in a row. */
const closing = (progress: Progress, distance: number | undefined): boolean => {
	if (distance === undefined) return true;

	if (distance < progress.nearest) {
		progress.nearest = distance;
		progress.stalls = 0;
		progress.jumping = false;

		return true;
	}

	progress.stalls += 1;

	return progress.stalls < STALL_BURSTS;
};

/** The block of `id` the next walk heads for, the nearest in sight on the first and then the one nearest the crosshair; or, with none in sight, how the approach ends. */
const target = async (run: GatherRun, progress: Progress, first: boolean): Promise<Approach | Toward> => {
	const crosshair = run.now.crosshair;
	const surface = (first ? candidates(run, run.now) : candidates(run, run.now).toSorted((a, b) => Math.abs(a.turn.yaw) - Math.abs(b.turn.yaw)))[0];
	const facing = ahead(run, run.now);

	if (surface === undefined && !facing) {
		if (first) return { kind: "gave-up", reason: "lost" };

		return (await sweep(run)) ? { kind: "reached" } : run.by === null ? { kind: "gave-up", reason: "unreachable", at: progress.at } : { kind: "stopped" };
	}

	progress.at = surface === undefined ? run.now.camera?.yaw : bearing(run.now, surface);
	const distance = surface?.blocks ?? (facing && crosshair?.kind === "target" ? crosshair.blocks : undefined);

	if (!closing(progress, distance)) return { kind: "gave-up", reason: "no-progress", at: progress.at };

	return { kind: "toward", surface, distance };
};

/** Turns to `surface` and clears the leaves on the line to it: the frame to walk from, or how the approach ends. */
const aim = async (run: GatherRun, surface: Toward["surface"]): Promise<Approach | { kind: "aimed"; seen: Observation }> => {
	if (surface !== undefined && !(await turn(run, surface.turn))) return { kind: "stopped" };
	const aimed = await next(run);

	if (aimed === null) return { kind: "stopped" };

	if (inReach(aimed, run.id)) return { kind: "reached" };

	if (leavesAhead(run, aimed)) {
		if (!(await clearLeaves(run))) return { kind: "stopped" };

		if (inReach(run.now, run.id)) return { kind: "reached" };
	}

	return { kind: "aimed", seen: aimed };
};

/** Walks from `from` toward the block, a burst as long as its distance takes, jumping if the last walk was blocked: how the walk ended, or null when the run ended. */
const walk = async (run: GatherRun, progress: Progress, from: Observation, distance: number | undefined): Promise<StepFacts | null> => {
	const keys = progress.jumping ? ({ forward: 1, strafe: 0, jump: true } as const) : ({ forward: 1, strafe: 0 } as const);

	const walked = await take(
		run,
		await heldStep(
			run.kit,
			from,
			{ keys, walks: true },
			{
				maxMs: budget(run, distance === undefined ? BURST_MS : Math.max(MIN_BURST_MS, Math.min(BURST_MS, (distance - 1) * WALK_MS_PER_BLOCK))),
				guards: run.guards,
				signal: run.signal,
				needs: ["crosshair"],
				until: ({ state }) => state.crosshair?.kind === "target" && state.crosshair.name === run.id,
			},
		),
	);

	if (walked === null || walked.isErr()) return null;

	if ((await next(run)) === null) return null;

	return walked.value;
};

/** What a walk that ended as `walked` leaves of the approach: a hazard ahead gives the block up; a blocked walk clears the leaves in the way or jumps next, and gives up when a jump was blocked too. Null to walk again. */
const walked = async (run: GatherRun, progress: Progress, { endedBy }: StepFacts): Promise<Approach | null> => {
	if (isHazard(endedBy)) return { kind: "gave-up", reason: endedBy, at: progress.at };

	if (endedBy !== "blocked") return null;

	if (inReach(run.now, run.id)) return { kind: "reached" };

	if (leavesAhead(run, run.now)) {
		if (!(await clearLeaves(run))) return { kind: "stopped" };

		if (inReach(run.now, run.id)) return { kind: "reached" };
		progress.jumping = false;

		return null;
	}

	if (progress.jumping) return { kind: "gave-up", reason: "blocked", at: progress.at };
	progress.jumping = true;

	return null;
};

/** One walk toward a block of `id`, turning to it first: how the approach ends at it, or null to walk again. */
const burst = async (run: GatherRun, progress: Progress, first: boolean): Promise<Approach | null> => {
	if (inReach(run.now, run.id)) return { kind: "reached" };
	const toward = await target(run, progress, first);

	if (toward.kind !== "toward") return toward;
	const aimed = await aim(run, toward.surface);

	if (aimed.kind !== "aimed") return aimed;
	const facts = await walk(run, progress, aimed.seen, toward.distance);

	return facts === null ? { kind: "stopped" } : walked(run, progress, facts);
};

/** Walks toward a block of `id`, turning to it before each walk, until the crosshair has one within reach. */
export const approach = async (run: GatherRun): Promise<Approach> => {
	const progress: Progress = { nearest: Number.POSITIVE_INFINITY, stalls: 0, jumping: false, at: undefined };

	for (let walks = 0; walks < MAX_BURSTS; walks++) {
		const ended = await burst(run, progress, walks === 0);

		if (ended !== null) return ended;
	}

	return { kind: "gave-up", reason: "no-progress", at: progress.at };
};
