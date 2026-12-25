import { Result } from "better-result";
import { changesBetween, type Seen } from "./changes.ts";
import { hazardAhead, standsInLava } from "./hazards.ts";
import { fairState } from "./state.ts";
import type { Applied, Button, Core, Displacement, Held, HelperRead, Observation, Outcome, PlumbingError, Settled } from "./public.ts";
import type { BotProblem, Dropped, GatherAfter, Guard, Guards, HeldAfter, MoveKeys, StepEnd, StepOptions } from "./public-bot.ts";

/** Every helper read the bot asks for, of those the run has on. */
export const ALL_READS: readonly HelperRead[] = ["crosshair", "heightGrid", "entities", "itemNames", "visibleSurfaces", "around"];

/**
 * What the bot's steps are built from: `core`, the bot's observation with every helper read the run has on, `poll`, an observation without the frame's image and with
 * only `reads` of those the run has on, which a held step looks at while it holds keys, and `has`, whether the run has a read on, known once it was asked for.
 */
export type StepKit = {
	core: Core;
	observe: () => Promise<Outcome<Observation>>;
	poll: (reads: readonly HelperRead[]) => Promise<Outcome<Observation>>;
	has: (read: HelperRead) => boolean;
};

/** How long a held step waits between two looks at a frame: each look reads no image and only the reads the step needs, so it can look often. */
const POLL_MS = 25;

/** How long a held step waits before its first look: about as long as its first input takes to reach the client, which a look before shows unapplied. */
const FIRST_POLL_MS = 100;

/** How long the feet must keep their place within their block before a walk counts as blocked: longer than the input takes to reach the client and show in a frame. */
const BLOCKED_MS = 600;

/** How many different frames must show the feet in their place for a walk to count as blocked: a client that draws few frames shows the same feet in every poll without their standing still. */
const BLOCKED_FRAMES = 4;

/** How long `mine` waits, once the crosshair changed, for the drop to reach the inventory, when the call gives no `pickupMs`. */
export const PICKUP_MS = 1500;

/** The longest one core hold of a button and of move keys may last; a longer step chains them. */
const HOLD_MAX_MS = { button: 10_000, move: 30_000 };

export const seenOf = ({ png: _png, ...seen }: Observation): Seen => seen;

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** Every guard, which a step's `endedBy` names when one fires. */
export const GUARDS: readonly Guard[] = ["damage", "air", "screen", "death", "water", "lava", "drop"];

const hurtBetween = (last: Seen, now: Seen): boolean => last.hud !== undefined && now.hud !== undefined && now.hud.health < last.hud.health;

/** The air a frame shows; a frame without it shows full air. */
const airOf = (seen: Seen): number => seen.hud?.air ?? Number.POSITIVE_INFINITY;

/**
 * The guard that fires from frame `last` to frame `now`, or null: the death screen, another screen, lower health, less air (absent air being full), and, for a step
 * that walks with the move `keys`, lava, water or a drop the near ground of `now` shows on the way (`hazardAhead`). Neither lower health
 * nor the lava under the feet ends a walk that `leavesLava`, which burns twice a second until it is out.
 */
export const guardBetween = (last: Seen, now: Seen, guards: Guards = {}, keys?: MoveKeys, leavesLava = false): Guard | null => {
	const on = (guard: Guard): boolean => guards[guard] !== false;

	if (on("death") && now.screen?.kind === "death") return "death";

	if (on("screen") && now.screen?.id !== last.screen?.id) return "screen";

	if (on("damage") && !leavesLava && hurtBetween(last, now)) return "damage";

	if (on("air") && last.hud !== undefined && airOf(now) < airOf(last)) return "air";

	const hazard = keys === undefined ? null : hazardAhead(now.heightGrid?.near, keys, leavesLava);

	return hazard !== null && on(hazard) ? hazard : null;
};

/** What an internal step knows of its ending before the bot adds the hits: the `after` of every step family, which the bot cuts to each family's own shape. */
export type StepFacts = HeldAfter & { endedBy: StepEnd; unguarded?: boolean; dropped: readonly Dropped[]; gathered?: Pick<GatherAfter, "got" | "gained" | "tried" | "skipped" | "leaves"> };

/** A step's result before the bot gives its errors a code: the `Applied` of its first input, with `ended` that of its last. */
export type InnerStep = Applied & { readonly after: Promise<Outcome<StepFacts>> };

/** What an internal step resolves to: a step that is running, or why it was refused. */
export type Stepped = Result<InnerStep, BotProblem>;

/** Why a step called with an aborted `signal` sends nothing. */
export const aborted = (): BotProblem => ({ kind: "Aborted", phase: "validation", message: "the signal was already aborted, so nothing was sent" });

export const badArgument = (field: string, message: string): Extract<PlumbingError, { kind: "BadArgument" }> => ({ kind: "BadArgument", phase: "validation", field, message });

/** The displacements added up, to a tenth of a block; undefined when none was reported. */
export const summed = (moves: readonly (Displacement | undefined)[]): Displacement | undefined => {
	const known = moves.filter((move) => move !== undefined);
	const tenths = (axis: keyof Displacement): number => Math.round(known.reduce((sum, move) => sum + move[axis], 0) * 10) / 10;

	return known.length === 0 ? undefined : { dx: tenths("dx"), dy: tenths("dy"), dz: tenths("dz") };
};

/** What `after` holds once `now` is observed: the frame, what it shows, and what changed since `before`. */
export const stepAfter = (before: Observation, now: Observation, endedBy: StepEnd, settled: Settled = {}, dropped: readonly Dropped[] = []): StepFacts => {
	const facts: StepFacts = { frame: now.frame, state: fairState(now), changed: changesBetween(seenOf(before), seenOf(now)), endedBy, dropped };

	if (settled.moved !== undefined) facts.moved = settled.moved;

	return facts;
};

/** What ended a held step, once something did, and the plumbing error that stopped it after its first input, if one did. */
type Ending = { by: StepEnd | null; failure: PlumbingError | null };

/**
 * How a held step is driven: a button, or move keys; `walks` makes the feet keeping their place end it as `blocked`, and `pickupMs` makes it wait up to that long, once `until` held, for the
 * inventory to change (0 not at all) and report what dropped. `clickEveryMs` clicks the button that often instead of holding it, as a player fighting does.
 */
export type Drive = { button: Button; walks?: never; pickupMs?: number; clickEveryMs?: number } | { keys: MoveKeys; walks: boolean; pickupMs?: never; clickEveryMs?: never };

/**
 * A held step's options: the caller's; `ends`, which ends the step as `until` does from the whole frame, of which `until` sees the state and the changes; and `needs`, the
 * reads that `until` and `ends` look at: an `until` without `needs` gets every read the bot has.
 */
export type HeldOptions = StepOptions & { ends?: (now: Seen) => boolean; needs?: readonly HelperRead[] };

/** Whether a held step walks with a guard on that looks at the near ground: lava, water or drop. */
const watchesGround = (drive: Drive, guards: Guards = {}): boolean =>
	"keys" in drive && (drive.keys.forward !== 0 || drive.keys.strafe !== 0) && (["water", "lava", "drop"] as const).some((guard) => guards[guard] !== false);

/** The reads a held step's polls ask for: the height grid where a guard looks at the near ground, and what `until` needs. */
const pollReads = (drive: Drive, { until, needs, guards }: HeldOptions): HelperRead[] => {
	const wanted = new Set<HelperRead>(until === undefined ? [] : (needs ?? ALL_READS));

	if (watchesGround(drive, guards)) wanted.add("heightGrid");

	return [...wanted];
};

/** The core holds or clicks of one held step: the first, every one, and the latest. */
type Driven = { first: Held; held: Held[]; latest: Held };

/**
 * Holds `drive` from `before` until a guard fires, `until` holds, a walk is blocked or `maxMs` pass, looking at a frame every `POLL_MS`, then stops it. One loop checks the guards and `until`,
 * and every way out of it stops the keys while they may still be down; an exception `until` throws ends the step so, and the call rejects with it once the keys are up.
 * Core holds are chained for a step longer than one may be, each sent for what is left of `maxMs` after the durations already sent: the broker answers a hold
 * that runs its course shortly before its keys are due up and starts the next one at that deadline, so the chain lasts as long as its durations add up to.
 * It resolves once the keys are up, and its `after` once the player is at rest.
 */
export const heldStep = async (kit: StepKit, before: Observation, drive: Drive, options: HeldOptions): Promise<Stepped> => {
	const { until, maxMs, guards, signal } = options;

	if (!Number.isSafeInteger(maxMs) || maxMs < 1) return Result.err(badArgument("maxMs", "maxMs is a positive safe integer"));

	if (signal?.aborted === true) return Result.err(aborted());
	const start = performance.now();
	const ending: Ending = { by: null, failure: null };
	const halt = Promise.withResolvers<void>();
	let halted = false;
	let driving = true;
	let stopping: Promise<Outcome<Applied>> | null = null;
	const holds = drive.clickEveryMs === undefined;
	/** Stops a hold chain's keys; clicks hold none, and end at their next wait once `halt` wakes it. */
	const stop = (): Promise<Outcome<Applied>> | null => (holds ? (stopping ??= kit.core.stop()) : null);

	const drove = (
		drive.clickEveryMs === undefined
			? holdChain(kit, drive, maxMs, () => halted || ending.by !== null)
			: clickChain(kit, drive.button, drive.clickEveryMs, start + maxMs, halt.promise, () => halted || ending.by !== null)
	)
		.then((driven) => {
			if (driven.isOk() && driven.value.failure !== null) ending.failure = driven.value.failure;

			return driven;
		})
		.finally(() => {
			driving = false;
			halt.resolve();
		});

	const cancel = (): void => {
		ending.by ??= "cancelled";
		halt.resolve();
		void stop();
	};

	signal?.addEventListener("abort", cancel, { once: true });
	const keys = "keys" in drive ? drive.keys : undefined;
	const reads = pollReads(drive, options);
	const onGround = watchesGround(drive, guards);
	let unguarded = false;
	let leavesLava = keys !== undefined && standsInLava(before.heightGrid?.near);

	/** Whether the step started with the feet in lava and every look since has shown lava under them, also while a jump lifts them off its floor. */
	const stillInLava = ({ heightGrid }: Seen): boolean => (leavesLava &&= heightGrid?.near === undefined || heightGrid.near.here.fluid === "lava");

	const checkGround = (now: Seen): void => {
		unguarded ||= onGround && now.heightGrid?.near === undefined && kit.has("heightGrid");
	};

	const watch = async (): Promise<StepEnd | null> => {
		let last = seenOf(before);
		let still = { at: start, inBlock: before.inBlock, frames: new Set([before.frame]) };

		for (let wait = FIRST_POLL_MS; driving && ending.by === null; wait = POLL_MS) {
			await Promise.race([sleep(wait), halt.promise]);

			if (!driving || ending.by !== null) return null;
			const observed = await kit.poll(reads);

			if (observed.isErr()) {
				ending.failure = observed.error;

				return "limit";
			}

			const now = seenOf(observed.value);
			const fired = guardBetween(last, now, guards, keys, stillInLava(now));

			if (fired !== null) return fired;
			checkGround(now);
			const inBlock = now.inBlock;

			if (drive.walks === true && inBlock !== undefined && still.inBlock !== undefined) {
				if (inBlock.x !== still.inBlock.x || inBlock.z !== still.inBlock.z) still = { at: performance.now(), inBlock, frames: new Set([now.frame]) };
				else {
					still.frames.add(now.frame);

					if (performance.now() - still.at >= BLOCKED_MS && still.frames.size >= BLOCKED_FRAMES) return "blocked";
				}
			}

			if (options.ends?.(now) === true) return "until";

			if (until !== undefined && (await until({ state: fairState(observed.value), changed: changesBetween(seenOf(before), now) }))) return "until";
			last = now;
		}

		return null;
	};

	let thrown: { error: unknown } | null = null;

	try {
		const by = await watch();

		ending.by ??= by;
	} catch (error) {
		thrown = { error };
	} finally {
		halted = true;
		halt.resolve();
		signal?.removeEventListener("abort", cancel);

		if (driving || stopping !== null) await stop();
	}

	const driven = await drove;

	if (thrown !== null) throw thrown.error;

	if (driven.isErr()) return Result.err(driven.error);
	const { first, held, latest } = driven.value;
	const endedBy = ending.by ?? "limit";
	const failed = ending.failure;

	const after = async (): Promise<Outcome<StepFacts>> => {
		if (failed !== null) return Result.err(failed);
		const settled = await Promise.all(held.map((each) => each.settled));
		const unsettled = settled.find((each) => each.isErr());

		if (unsettled?.isErr() === true) return Result.err(unsettled.error);
		const moved = summed(settled.map((each) => (each.isOk() ? each.value.moved : undefined)));
		const measured: Settled = {};

		if (moved !== undefined) measured.moved = moved;

		if (drive.walks === true) measured.blocked = endedBy === "blocked";
		const now = await kit.observe();

		if (now.isErr() || drive.pickupMs === undefined || endedBy !== "until") return now.map((seen) => ({ ...stepAfter(before, seen, endedBy, measured), unguarded }));
		const picked = await pickedUp(kit, before, now.value, drive.pickupMs, signal);

		return picked.map(({ seen, dropped, cancelled }) => stepAfter(before, seen, cancelled ? "cancelled" : endedBy, measured, dropped));
	};

	const step: InnerStep = { command: first.command, appliedAt: first.appliedAt, after: after() };

	if (latest.ended !== undefined) step.ended = latest.ended;

	return Result.ok(step);
};

/** A drive's core results and the plumbing error that broke its chain after the first, if one did. */
type Chain = Outcome<Driven & { failure: PlumbingError | null }>;

/** The core holds of a drive, chained while each runs its course and `maxMs` is not all sent, until `done` says the step ended. */
const holdChain = async (kit: StepKit, drive: Drive, maxMs: number, done: () => boolean): Promise<Chain> => {
	let unsentMs = maxMs;

	const send = (): Promise<Outcome<Held>> => {
		const durationMs = Math.min(unsentMs, "button" in drive ? HOLD_MAX_MS.button : HOLD_MAX_MS.move);

		unsentMs -= durationMs;

		return "button" in drive ? kit.core.interact({ hold: drive.button, durationMs }) : kit.core.move({ ...drive.keys, durationMs });
	};

	const first = await send();

	if (first.isErr()) return Result.err(first.error);
	const held = [first.value];
	let latest = first.value;

	while (!done() && latest.ended === "duration" && unsentMs > 0) {
		const next = await send();

		if (next.isErr()) return Result.ok({ first: first.value, held, latest, failure: next.error });
		held.push(next.value);
		latest = next.value;
	}

	return Result.ok({ first: first.value, held, latest, failure: null });
};

const NOT_HELD: Promise<Outcome<Settled>> = Promise.resolve(Result.ok({}));

/** Clicks of `button` every `everyMs` while the next one comes before `deadline`, until `done` says the step ended, which `halt` wakes the wait between two clicks for. */
const clickChain = async (kit: StepKit, button: Button, everyMs: number, deadline: number, halt: Promise<void>, done: () => boolean): Promise<Chain> => {
	const click = async (): Promise<Outcome<Held>> => (await kit.core.interact({ click: button })).map((applied) => ({ ...applied, settled: NOT_HELD }));
	const first = await click();

	if (first.isErr()) return Result.err(first.error);
	const held = [first.value];

	for (;;) {
		const last = performance.now() + everyMs > deadline;

		await Promise.race([sleep(last ? deadline - performance.now() : everyMs), halt]);

		if (last || done()) return Result.ok({ first: first.value, held, latest: held.at(-1) ?? first.value, failure: null });
		const next = await click();

		if (next.isErr()) return Result.ok({ first: first.value, held, latest: held.at(-1) ?? first.value, failure: next.error });
		held.push(next.value);
	}
};

/** The dropped items a frame shows, each with its name when the run's reads name it. */
const droppedIn = (seen: Observation): Dropped[] => (seen.entities ?? []).filter((entity) => entity.kind === "item").map((entity) => (entity.item === undefined ? {} : { name: entity.item }));

/**
 * The first frame from `now` on whose inventory differs from `before`'s, or the last one within `pickupMs`, with the dropped items that the frames of the wait showed
 * at most at once. The wait looks at frames with only the reads that name dropped items, then observes once more for the frame it ends on. `pickupMs` 0 looks at `now` alone.
 */
const pickedUp = async (
	kit: StepKit,
	before: Observation,
	now: Observation,
	pickupMs: number,
	signal?: AbortSignal,
): Promise<Outcome<{ seen: Observation; dropped: Dropped[]; cancelled: boolean }>> => {
	const until = performance.now() + pickupMs;
	let seen = now;
	let dropped = droppedIn(now);
	let polled = false;

	while (changesBetween(seenOf(before), seenOf(seen)).inventory.length === 0 && performance.now() < until && signal?.aborted !== true) {
		await sleep(POLL_MS);
		const next = await kit.poll(["entities", "itemNames"]);

		if (next.isErr()) return Result.err(next.error);
		seen = next.value;
		polled = true;
		const items = droppedIn(seen);

		if (items.length > dropped.length) dropped = items;
	}

	const last: Outcome<Observation> = polled ? await kit.observe() : Result.ok(seen);

	return last.map((frame) => ({ seen: frame, dropped, cancelled: signal?.aborted === true && changesBetween(seenOf(before), seenOf(frame)).inventory.length === 0 }));
};
