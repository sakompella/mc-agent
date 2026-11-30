import { Result } from "better-result";
import { changesBetween, type Seen } from "./changes.ts";
import { isHazard } from "./hazards.ts";
import { fairState } from "./state.ts";
import { GUARDS, guardBetween, seenOf, type StepFacts, type StepKit, type Stepped } from "./steps.ts";
import type { ToolPlan } from "./tools.ts";
import type { Applied, Observation, PlumbingError, SlotChange, Turn } from "./public.ts";
import type { BotProblem, BotRefusal, Guards, Skipped, StepEnd, Until } from "./public-bot.ts";

/** The distance in whole blocks at which a target counts as within reach when the client does not say: the game's block reach is 4.5. */
const REACH_BLOCKS = 4;

/** A block within this many degrees of the bearing of a skipped one is taken for it. */
const SKIP_DEGREES = 12;

/** Turns smaller than this are not sent: the crosshair is on it already. */
const MIN_TURN = 1.5;

/** What leaves drop that a walk over the drop picks up: counted as no gain of the block the gather is after. */
const LEAF_DROP = /_sapling$|^(stick|apple)$/;

/** Leaves, and only leaves, stand in the way of a log and are broken for it: the crosshair is on one when it is. */
const isLeaves = (name: string): boolean => name.endsWith("_leaves");

const isRefusal = (error: BotProblem): error is BotRefusal => error.kind === "NoItem" || error.kind === "WrongScreen" || error.kind === "NoTarget" || error.kind === "Aborted";

/** The items a frame shows the player holds, by game id: the hotbar and the inventory. */
export const heldNames = (seen: Observation): string[] => [
	...(seen.hotbar?.slots ?? []).flatMap((stack) => (stack === null ? [] : [stack.name])),
	...(seen.inventory ?? []).flatMap((slot) => (slot.item === undefined ? [] : [slot.item.name])),
];

/** How many items the inventory gained in `changes`, by item name: a name that lost items counts nothing, so swapping stacks gains none. */
export const gainOf = (changes: readonly SlotChange[]): { name: string; count: number }[] => {
	const net = new Map<string, number>();

	for (const { from, to } of changes) {
		if (from !== undefined) net.set(from.name, (net.get(from.name) ?? 0) - from.count);

		if (to !== undefined) net.set(to.name, (net.get(to.name) ?? 0) + to.count);
	}

	return [...net].flatMap(([name, count]) => (count > 0 ? [{ name, count }] : []));
};

export const total = (gained: readonly { count: number }[]): number => gained.reduce((sum, { count }) => sum + count, 0);

/** A block of the wanted id the frame shows or, with the `around` read, that is in sight in any direction: the camera turn that puts it under the crosshair, its distance in blocks if known and how much of the frame it covers (none for one beside the frame). */
export type Sighted = { turn: Turn; blocks?: number; cells: number };

/** The bearing of a block in degrees from south, from the frame's camera and the turn that puts it under the crosshair. */
export const bearing = (seen: Observation, sighted: Sighted): number | undefined => (seen.camera === undefined ? undefined : seen.camera.yaw + sighted.turn.yaw);

const apart = (a: number, b: number): number => Math.abs(((((a - b + 180) % 360) + 360) % 360) - 180);

/** The block the crosshair is on, within reach: named `id`, `inReach` or, where the client does not say, near. */
export const inReach = (seen: Observation, id: string): boolean => {
	const target = seen.crosshair;

	return target?.kind === "target" && target.name === id && (target.inReach === true || (target.inReach === undefined && target.blocks !== undefined && target.blocks <= REACH_BLOCKS));
};

/**
 * A gather as it goes: what it was called with (the block `id`, `count`, `maxMs`, `guards`, `until`, `signal`), the tool `plan` for the block, the frame `before` it and when it `started`;
 * its first and latest input, how it ended or failed, the blocks it gave up on and the bearings they were at, how many blocks it went for and how many leaves it broke on the way;
 * and the frame the guards were `last` checked at and the newest frame, `now`.
 */
export type GatherRun = {
	readonly kit: StepKit;
	readonly id: string;
	readonly count: number;
	readonly maxMs: number;
	readonly guards: Guards | undefined;
	readonly until: Until | undefined;
	readonly signal: AbortSignal | undefined;
	readonly plan: ToolPlan | undefined;
	readonly before: Observation;
	readonly started: number;
	first?: Applied;
	latest?: Applied;
	by: StepEnd | null;
	failure: PlumbingError | null;
	skipped: Skipped[];
	bearings: number[];
	tried: number;
	leaves: number;
	last: Seen;
	now: Observation;
};

const remaining = (run: GatherRun): number => run.maxMs - (performance.now() - run.started);

/** `ms`, cut to what is left of the gather's time, and at least 1. */
export const budget = (run: GatherRun, ms: number): number => Math.max(1, Math.min(Math.ceil(ms), Math.ceil(remaining(run))));

export const end = (run: GatherRun, by: StepEnd): void => {
	run.by ??= by;
};

const fail = (run: GatherRun, error: PlumbingError): null => {
	run.failure = error;
	end(run, "limit");

	return null;
};

export const note = (run: GatherRun, applied: Applied): void => {
	run.first ??= applied;
	run.latest = applied;
};

/** The newest frame, or null with the run ended when none comes. */
export const watch = async (run: GatherRun): Promise<Observation | null> => {
	const seen = await run.kit.observe();

	if (seen.isErr()) return fail(run, seen.error);
	run.now = seen.value;

	return run.now;
};

/** Whether the run is over at `seen`: ended already, aborted, out of time, a guard fired since the last frame, or `until` holds. */
export const over = async (run: GatherRun, seen: Observation): Promise<boolean> => {
	if (run.by === null && run.signal?.aborted === true) end(run, "cancelled");

	if (run.by === null && remaining(run) <= 0) end(run, "limit");

	if (run.by === null) {
		const fired = guardBetween(run.last, seenOf(seen), run.guards);

		run.last = seenOf(seen);

		if (fired !== null) end(run, fired);
	}

	if (run.by === null && run.until !== undefined && (await run.until({ state: fairState(seen), changed: changesBetween(seenOf(run.before), seenOf(seen)) }))) end(run, "until");

	return run.by !== null;
};

/** A new frame, and whether the run goes on at it. */
export const next = async (run: GatherRun): Promise<Observation | null> => {
	const seen = await watch(run);

	return seen === null || (await over(run, seen)) ? null : seen;
};

/** Runs a sub-step to its end: its facts, or a refusal that left nothing sent, or null when it failed or a guard, the signal or a failure ended the run. A walk ended by a hazard ahead does not end the run: the caller skips the block it walked to. */
export const take = async (run: GatherRun, stepped: Stepped): Promise<Result<StepFacts, BotRefusal> | null> => {
	if (stepped.isErr()) {
		if (!isRefusal(stepped.error)) return fail(run, stepped.error);

		if (stepped.error.kind === "Aborted") end(run, "cancelled");

		return Result.err(stepped.error);
	}

	note(run, stepped.value);
	const after = await stepped.value.after;

	if (after.isErr()) return fail(run, after.error);
	const by = after.value.endedBy;

	if (by === "cancelled" || (GUARDS.some((guard) => guard === by) && !isHazard(by))) end(run, by);

	return run.by === null ? Result.ok(after.value) : null;
};

/** Turns the camera by `turn`, unless it is too small to matter; false when the run ended. */
export const turn = async (run: GatherRun, by: { yaw: number; pitch: number }): Promise<boolean> => {
	if (Math.abs(by.yaw) < MIN_TURN && Math.abs(by.pitch) < MIN_TURN) return true;
	const looked = await run.kit.core.look(by);

	if (looked.isErr()) return fail(run, looked.error) !== null;
	note(run, looked.value);

	return true;
};

export const skip = (run: GatherRun, reason: Skipped["reason"], seen: Observation, at?: number, away?: number): void => {
	const skipped: Skipped = { reason };
	const blocks = away ?? (seen.crosshair?.kind === "target" ? seen.crosshair.blocks : undefined);
	const facing = at ?? seen.camera?.yaw;

	if (blocks !== undefined) skipped.blocks = blocks;
	run.skipped.push(skipped);

	if (facing !== undefined) run.bearings.push(facing);
};

/** The blocks of `id` in sight that are not one skipped, nearest first, those with no distance last: those in every direction when the run has the `around` read, else those in view. */
export const candidates = (run: GatherRun, seen: Observation): Sighted[] =>
	(seen.around === undefined ? (seen.visibleSurfaces ?? []) : seen.around.blocks.map(({ name, turn, blocks }) => ({ name, turn, blocks, cells: 0 })))
		.filter((sighted) => sighted.name === run.id && !run.bearings.some((skipped) => apart(skipped, bearing(seen, sighted) ?? skipped + 180) < SKIP_DEGREES))
		.toSorted((a, b) => (a.blocks ?? Number.POSITIVE_INFINITY) - (b.blocks ?? Number.POSITIVE_INFINITY) || b.cells - a.cells);

/** Whether the crosshair is on a block of `id`, out of reach, that is not one skipped: the camera faces its bearing. */
export const ahead = (run: GatherRun, seen: Observation): boolean =>
	seen.crosshair?.kind === "target" && seen.crosshair.name === run.id && !run.bearings.some((skipped) => seen.camera !== undefined && apart(skipped, seen.camera.yaw) < SKIP_DEGREES);

/** What the inventory gained since the call, less what leaves dropped: the drops of the leaves broken on the way are not the block's. */
export const counted = (run: GatherRun, { name }: { name: string }): boolean => run.leaves === 0 || !LEAF_DROP.test(name);

export const gains = (run: GatherRun, seen: Observation): { name: string; count: number }[] =>
	gainOf(changesBetween(seenOf(run.before), seenOf(seen)).inventory).filter((gained) => counted(run, gained));

export const gain = (run: GatherRun, seen: Observation): number => total(gains(run, seen));

/** Whether the crosshair is on a block of leaves within reach, and the gather is not after leaves itself. */
export const leavesAhead = (run: GatherRun, seen: Observation): boolean => {
	const target = seen.crosshair;

	return (
		!isLeaves(run.id) &&
		target?.kind === "target" &&
		isLeaves(target.name) &&
		(target.inReach === true || (target.inReach === undefined && target.blocks !== undefined && target.blocks <= REACH_BLOCKS))
	);
};
