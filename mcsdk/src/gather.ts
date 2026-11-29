import { Result } from "better-result";
import { changesBetween } from "./changes.ts";
import { isHazard } from "./hazards.ts";
import { equip, wrongScreen } from "./menus.ts";
import { MINE_MS, mineStep } from "./mining.ts";
import { fairState } from "./state.ts";
import { aborted, GUARDS, guardBetween, heldStep, type InnerStep, seenOf, type StepFacts, type StepKit, stepAfter, type Stepped } from "./steps.ts";
import { bestTool, leastTool, toolPlan } from "./tools.ts";
import type { Applied, BotProblem, BotRefusal, GatherOptions, Observation, PlumbingError, SlotChange, Skipped, StepEnd, Turn } from "./public.ts";

/** `gather`'s `maxMs` when the caller gives none. */
const GATHER_MS = 60_000;

/** The distance in whole blocks at which a target counts as within reach when the client does not say: the game's block reach is 4.5. */
const REACH_BLOCKS = 4;

/** How long one walk toward a block lasts before the frame is looked at again, and how many such walks one block gets. */
const BURST_MS = 1500;

const MAX_BURSTS = 12;

/** How far a walk of a given length takes the player, from the game's walking speed of 4.3 blocks a second, so that a block `n` blocks off is walked toward in bursts that stop a block short of it, where the camera is aimed again. */
const WALK_MS_PER_BLOCK = 230;

const MIN_BURST_MS = 250;

/** How many walks in a row may leave the block no nearer before it is given up. */
const STALL_BURSTS = 3;

/** A block within this many degrees of the bearing of a skipped one is taken for it. */
const SKIP_DEGREES = 12;

/** After this many skipped blocks nothing is left worth trying. */
const MAX_SKIPPED = 6;

/** A search with none in view turns this far at a time, as many times as it takes to come round. */
const SCAN_DEGREES = 60;

const SCAN_TURNS = 6;

/** Turns smaller than this are not sent: the crosshair is on it already. */
const MIN_TURN = 1.5;

/** The looks, in degrees of pitch from the last, with which a block that is near but not under the crosshair is searched for, down first because a trunk's foot is where the reach is, then up past 60° for the logs of a trunk the foot of which is gone. */
const SWEEP_PITCHES = [15, 15, 15, 15, -75, -15, -15, -15, -15] as const;

/** How long the pickup walk lasts, from the distance of the block: this much per block of it, and a floor and a ceiling. */
const PICKUP_BASE_MS = 400;

const PICKUP_PER_BLOCK_MS = 250;

const PICKUP_MAX_MS = 2500;

/** How long `mine` waits for the drop to reach the inventory before `gather` walks onto it. */
const MINE_PICKUP_MS = 600;

/** Leaves, and only leaves, stand in the way of a log and are broken for it: the crosshair is on one when it is. */
const isLeaves = (name: string): boolean => name.endsWith("_leaves");

/** How long the leaves on the line to a block are mined at once, and how many times in a row leaves are cleared before the block is given up. */
const LEAVES_MS = 5000;

const MAX_LEAF_CLEARS = 6;

/** What leaves drop that a walk over the drop picks up: counted as no gain of the block the gather is after. */
const LEAF_DROP = /_sapling$|^(stick|apple)$/;

const isRefusal = (error: BotProblem): error is BotRefusal => error.kind === "NoItem" || error.kind === "WrongScreen" || error.kind === "NoTarget" || error.kind === "Aborted";

/** The items a frame shows the player holds, by game id: the hotbar and the inventory. */
const heldNames = (seen: Observation): string[] => [
	...(seen.hotbar?.slots ?? []).flatMap((stack) => (stack === null ? [] : [stack.name])),
	...(seen.inventory ?? []).flatMap((slot) => (slot.item === undefined ? [] : [slot.item.name])),
];

/** How many items the inventory gained in `changes`, by item name: a name that lost items counts nothing, so swapping stacks gains none. */
const gainOf = (changes: readonly SlotChange[]): { name: string; count: number }[] => {
	const net = new Map<string, number>();

	for (const { from, to } of changes) {
		if (from !== undefined) net.set(from.name, (net.get(from.name) ?? 0) - from.count);

		if (to !== undefined) net.set(to.name, (net.get(to.name) ?? 0) + to.count);
	}

	return [...net].flatMap(([name, count]) => (count > 0 ? [{ name, count }] : []));
};

const total = (gained: readonly { count: number }[]): number => gained.reduce((sum, { count }) => sum + count, 0);

/** A block of the wanted id the frame shows or, with the `around` read, that is in sight in any direction: the camera turn that puts it under the crosshair, its distance in blocks if known and how much of the frame it covers (none for one beside the frame). */
type Sighted = { turn: Turn; blocks?: number; cells: number };

/** The bearing of a block in degrees from south, from the frame's camera and the turn that puts it under the crosshair. */
const bearing = (seen: Observation, sighted: Sighted): number | undefined => (seen.camera === undefined ? undefined : seen.camera.yaw + sighted.turn.yaw);

const apart = (a: number, b: number): number => Math.abs(((((a - b + 180) % 360) + 360) % 360) - 180);

/** The block the crosshair is on, within reach: named `id`, `inReach` or, where the client does not say, near. */
const inReach = (seen: Observation, id: string): boolean => {
	const target = seen.crosshair;

	return target?.kind === "target" && target.name === id && (target.inReach === true || (target.inReach === undefined && target.blocks !== undefined && target.blocks <= REACH_BLOCKS));
};

/** What a gather knows as it goes: its first and latest input, how it ended or failed, the blocks it gave up on and the bearings they were at, how many blocks it went for and how many leaves it broke on the way. */
type Run = { first?: Applied; latest?: Applied; by: StepEnd | null; failure: PlumbingError | null; skipped: Skipped[]; bearings: number[]; tried: number; leaves: number };

type Approach = { kind: "reached" } | { kind: "stopped" } | { kind: "gave-up"; reason: Skipped["reason"]; at?: number };

/**
 * Collects blocks of `id` from what the frames show; `after` carries what it got. See `Bot.gather`. It runs sub-steps in turn (turns, walks, an equip, mines) and ends as one step: the `Applied` it resolves
 * with is that of its first input, and its `after` once the player is at rest.
 */
export const gatherStep = async (kit: StepKit, id: string, { count = 1, maxMs = GATHER_MS, guards, until, signal }: GatherOptions): Promise<Stepped> => {
	if (signal?.aborted === true) return Result.err(aborted());
	const observed = await kit.observe();

	if (observed.isErr()) return Result.err(observed.error);
	const before = observed.value;

	if (before.screen?.kind !== "game") return Result.err(wrongScreen(before, "gather works from the game screen"));

	if (before.crosshair === undefined && before.visibleSurfaces === undefined && before.around === undefined)
		return Result.err({
			kind: "NoTarget",
			phase: "validation",
			reason: "read-off",
			message: "the run has the crosshair, visibleSurfaces and around reads off, so gather has nothing to find a block by",
		});
	const plan = toolPlan(id);

	if (plan?.required === true && bestTool(plan, heldNames(before)) === undefined)
		return Result.err({ kind: "NoItem", phase: "validation", item: leastTool(plan), message: `${id} drops nothing without a ${leastTool(plan)} or better, and none is held` });
	const started = performance.now();
	const remaining = (): number => maxMs - (performance.now() - started);
	const budget = (ms: number): number => Math.max(1, Math.min(Math.ceil(ms), Math.ceil(remaining())));

	const run: Run = { by: null, failure: null, skipped: [], bearings: [], tried: 0, leaves: 0 };

	let last = seenOf(before);
	let now = before;

	const end = (by: StepEnd): void => {
		run.by ??= by;
	};

	const fail = (error: PlumbingError): null => {
		run.failure = error;
		end("limit");

		return null;
	};

	const note = (applied: Applied): void => {
		run.first ??= applied;
		run.latest = applied;
	};

	/** The newest frame, or null with the run ended when none comes. */
	const watch = async (): Promise<Observation | null> => {
		const seen = await kit.observe();

		if (seen.isErr()) return fail(seen.error);
		now = seen.value;

		return now;
	};

	/** Whether the run is over at `seen`: ended already, aborted, out of time, a guard fired since the last frame, or `until` holds. */
	const over = async (seen: Observation): Promise<boolean> => {
		if (run.by === null && signal?.aborted === true) end("cancelled");

		if (run.by === null && remaining() <= 0) end("limit");

		if (run.by === null) {
			const fired = guardBetween(last, seenOf(seen), guards);

			last = seenOf(seen);

			if (fired !== null) end(fired);
		}

		if (run.by === null && until !== undefined && (await until({ state: fairState(seen), changed: changesBetween(seenOf(before), seenOf(seen)) }))) end("until");

		return run.by !== null;
	};

	/** A new frame, and whether the run goes on at it. */
	const next = async (): Promise<Observation | null> => {
		const seen = await watch();

		return seen === null || (await over(seen)) ? null : seen;
	};

	/** Runs a sub-step to its end: its facts, or a refusal that left nothing sent, or null when it failed or a guard, the signal or a failure ended the run. A walk ended by a hazard ahead does not end the run: the caller skips the block it walked to. */
	const take = async (stepped: Stepped): Promise<Result<StepFacts, BotRefusal> | null> => {
		if (stepped.isErr()) {
			if (!isRefusal(stepped.error)) return fail(stepped.error);

			if (stepped.error.kind === "Aborted") end("cancelled");

			return Result.err(stepped.error);
		}

		note(stepped.value);
		const after = await stepped.value.after;

		if (after.isErr()) return fail(after.error);
		const by = after.value.endedBy;

		if (by === "cancelled" || (GUARDS.some((guard) => guard === by) && !isHazard(by))) end(by);

		return run.by === null ? Result.ok(after.value) : null;
	};

	/** Turns the camera by `turn`, unless it is too small to matter; false when the run ended. */
	const turn = async (by: { yaw: number; pitch: number }): Promise<boolean> => {
		if (Math.abs(by.yaw) < MIN_TURN && Math.abs(by.pitch) < MIN_TURN) return true;
		const looked = await kit.core.look(by);

		if (looked.isErr()) return fail(looked.error) !== null;
		note(looked.value);

		return true;
	};

	const skip = (reason: Skipped["reason"], seen: Observation, at?: number, away?: number): void => {
		const skipped: Skipped = { reason };
		const blocks = away ?? (seen.crosshair?.kind === "target" ? seen.crosshair.blocks : undefined);
		const facing = at ?? seen.camera?.yaw;

		if (blocks !== undefined) skipped.blocks = blocks;
		run.skipped.push(skipped);

		if (facing !== undefined) run.bearings.push(facing);
	};

	/** The blocks of `id` in sight that are not one skipped, nearest first, those with no distance last: those in every direction when the run has the `around` read, else those in view. */
	const candidates = (seen: Observation): Sighted[] =>
		(seen.around === undefined ? (seen.visibleSurfaces ?? []) : seen.around.blocks.map(({ name, turn, blocks }) => ({ name, turn, blocks, cells: 0 })))
			.filter((sighted) => sighted.name === id && !run.bearings.some((skipped) => apart(skipped, bearing(seen, sighted) ?? skipped + 180) < SKIP_DEGREES))
			.toSorted((a, b) => (a.blocks ?? Number.POSITIVE_INFINITY) - (b.blocks ?? Number.POSITIVE_INFINITY) || b.cells - a.cells);

	/** Whether the crosshair is on a block of `id`, out of reach, that is not one skipped: the camera faces its bearing. */
	const ahead = (seen: Observation): boolean =>
		seen.crosshair?.kind === "target" && seen.crosshair.name === id && !run.bearings.some((skipped) => seen.camera !== undefined && apart(skipped, seen.camera.yaw) < SKIP_DEGREES);

	/** What the inventory gained since the call, less what leaves dropped: the drops of the leaves broken on the way are not the block's. */
	const counted = ({ name }: { name: string }): boolean => run.leaves === 0 || !LEAF_DROP.test(name);

	const gains = (seen: Observation): { name: string; count: number }[] => gainOf(changesBetween(seenOf(before), seenOf(seen)).inventory).filter(counted);

	const gain = (seen: Observation): number => total(gains(seen));

	/** Whether the crosshair is on a block of leaves within reach, and the gather is not after leaves itself. */
	const leavesAhead = (seen: Observation): boolean => {
		const target = seen.crosshair;

		return (
			!isLeaves(id) && target?.kind === "target" && isLeaves(target.name) && (target.inReach === true || (target.inReach === undefined && target.blocks !== undefined && target.blocks <= REACH_BLOCKS))
		);
	};

	/** Breaks the leaves on the line to the block, with the crosshair on each as it breaks, until the crosshair is on something else or the run ends; false when the run ended. */
	const clearLeaves = async (): Promise<boolean> => {
		for (let clears = 0; clears < MAX_LEAF_CLEARS && leavesAhead(now); clears++) {
			const mined = await take(await mineStep(kit, { maxMs: budget(LEAVES_MS), pickupMs: 0, guards, signal }));

			if (mined === null) return false;

			if (mined.isErr()) return true;
			run.leaves += 1;

			if ((await watch()) === null) return false;
			last = seenOf(now);
		}

		return true;
	};

	/** Pitches the camera, down first, until a block of `id` is within reach under the crosshair: where a trunk's foot is. */
	const sweep = async (): Promise<boolean> => {
		for (const pitch of SWEEP_PITCHES) {
			if (!(await turn({ yaw: 0, pitch }))) return false;
			const seen = await next();

			if (seen === null) return false;

			if (inReach(seen, id)) return true;
		}

		return false;
	};

	/** Walks toward a block of `id`, turning to it before each walk, until the crosshair has one within reach. */
	const approach = async (): Promise<Approach> => {
		let nearest = Number.POSITIVE_INFINITY;
		let stalls = 0;
		let jumping = false;
		let at: number | undefined;

		for (let burst = 0; burst < MAX_BURSTS; burst++) {
			if (inReach(now, id)) return { kind: "reached" };
			const crosshair = now.crosshair;
			const surface = (burst === 0 ? candidates(now) : candidates(now).toSorted((a, b) => Math.abs(a.turn.yaw) - Math.abs(b.turn.yaw)))[0];
			const facing = ahead(now);

			if (surface === undefined && !facing) {
				if (burst === 0) return { kind: "gave-up", reason: "lost" };

				return (await sweep()) ? { kind: "reached" } : run.by === null ? { kind: "gave-up", reason: "unreachable", at } : { kind: "stopped" };
			}

			at = surface === undefined ? now.camera?.yaw : bearing(now, surface);
			const distance = surface?.blocks ?? (facing && crosshair?.kind === "target" ? crosshair.blocks : undefined);

			if (distance !== undefined) {
				if (distance < nearest) {
					nearest = distance;
					stalls = 0;
					jumping = false;
				} else if (++stalls >= STALL_BURSTS) return { kind: "gave-up", reason: "no-progress", at };
			}

			if (surface !== undefined && !(await turn(surface.turn))) return { kind: "stopped" };
			const aimed = await next();

			if (aimed === null) return { kind: "stopped" };

			if (inReach(aimed, id)) return { kind: "reached" };

			if (leavesAhead(aimed)) {
				if (!(await clearLeaves())) return { kind: "stopped" };

				if (inReach(now, id)) return { kind: "reached" };
			}

			const keys = jumping ? ({ forward: 1, strafe: 0, jump: true } as const) : ({ forward: 1, strafe: 0 } as const);

			const walked = await take(
				await heldStep(
					kit,
					aimed,
					{ keys, walks: true },
					{
						maxMs: budget(distance === undefined ? BURST_MS : Math.max(MIN_BURST_MS, Math.min(BURST_MS, (distance - 1) * WALK_MS_PER_BLOCK))),
						guards,
						signal,
						until: ({ state }) => state.crosshair?.kind === "target" && state.crosshair.name === id,
					},
				),
			);

			if (walked === null || walked.isErr()) return { kind: "stopped" };

			if ((await next()) === null) return { kind: "stopped" };

			if (isHazard(walked.value.endedBy)) return { kind: "gave-up", reason: walked.value.endedBy, at };

			if (walked.value.endedBy === "blocked") {
				if (inReach(now, id)) return { kind: "reached" };

				if (leavesAhead(now)) {
					if (!(await clearLeaves())) return { kind: "stopped" };

					if (inReach(now, id)) return { kind: "reached" };
					jumping = false;
					continue;
				}

				if (jumping) return { kind: "gave-up", reason: "blocked", at };
				jumping = true;
			}
		}

		return { kind: "gave-up", reason: "no-progress", at };
	};

	/** Mines the block under the crosshair with the best tool held, and walks onto its drop if it was not picked up: the inventory's gain from it, or null when the run ended or the block was given up. */
	const mine = async (): Promise<"got" | "skipped" | "retry" | "stopped"> => {
		const held = gain(now);
		const away = now.crosshair?.kind === "target" ? now.crosshair.blocks : undefined;
		const tool = plan === undefined ? undefined : bestTool(plan, heldNames(now));

		if (plan?.required === true && tool === undefined) {
			skip("no-tool", now);
			end("no-target");

			return "skipped";
		}

		if (tool !== undefined && now.hotbar?.slots[now.hotbar.selected]?.name !== tool) {
			const equipped = await take(await equip(kit, tool, { guards, signal }));

			if (equipped === null) return "stopped";
			const seen = await watch();

			if (seen === null) return "stopped";
			last = seenOf(seen);
		}

		const need = count - held;
		const mined = await take(await mineStep(kit, { maxMs: budget(MINE_MS), pickupMs: MINE_PICKUP_MS, guards, signal }, ({ changed }) => total(gainOf(changed.inventory).filter(counted)) >= need));

		if (mined === null) return "stopped";

		if (mined.isErr()) return mined.error.kind === "NoTarget" ? "retry" : "stopped";
		const seen = await watch();

		if (seen === null) return "stopped";

		if (gain(seen) > held) return "got";

		if (mined.value.endedBy === "limit") {
			skip("no-progress", seen, undefined, away);

			return "skipped";
		}

		const ms = Math.min(PICKUP_MAX_MS, PICKUP_BASE_MS + (away ?? 2) * PICKUP_PER_BLOCK_MS);

		const walked = await take(
			await heldStep(kit, seen, { keys: { forward: 1, strafe: 0 }, walks: true }, { maxMs: budget(ms), guards, signal, until: ({ changed }) => total(gainOf(changed.inventory).filter(counted)) > 0 }),
		);

		if (walked === null) return "stopped";
		const after = await watch();

		if (after === null) return "stopped";

		if (gain(after) > held) return "got";
		skip(walked.isOk() && isHazard(walked.value.endedBy) ? walked.value.endedBy : "no-pickup", after, undefined, away);

		return "skipped";
	};

	/** Turns once round looking for a block of `id`: the frame that shows one, or null when the run ended or there is none. */
	const scan = async (): Promise<Observation | null> => {
		for (let step = 0; step < SCAN_TURNS; step++) {
			const pitch = now.camera === undefined || Math.abs(now.camera.pitch) < 15 ? 0 : -now.camera.pitch;

			if (!(await turn({ yaw: SCAN_DEGREES, pitch }))) return null;
			const seen = await next();

			if (seen === null) return null;

			if (inReach(seen, id) || candidates(seen).length > 0 || ahead(seen)) return seen;
		}

		return null;
	};

	while (run.by === null && gain(now) < count) {
		if (await over(now)) break;

		if (run.skipped.length >= MAX_SKIPPED) {
			end("no-target");
			break;
		}

		if (!inReach(now, id) && candidates(now).length === 0 && !ahead(now) && (now.around !== undefined || (await scan()) === null)) {
			end("no-target");
			break;
		}

		run.tried += 1;

		if (!inReach(now, id)) {
			const approached = await approach();

			if (approached.kind === "stopped") break;

			if (approached.kind === "gave-up") {
				skip(approached.reason, now, approached.at);
				continue;
			}
		}

		if ((await mine()) === "stopped") break;

		if ((await watch()) === null) break;
	}

	/** An input that is no input, for a run that sent none: it ended before it could. */
	if (run.first === undefined && run.failure === null) {
		const stopped = await kit.core.stop();

		if (stopped.isErr()) return Result.err(stopped.error);
		note(stopped.value);
	}

	const finish = async (): Promise<Result<StepFacts, PlumbingError>> => {
		if (run.failure !== null) return Result.err(run.failure);
		const seen = await kit.observe();

		return seen.map((frame) => ({
			...stepAfter(before, frame, run.by ?? "done"),
			gathered: { got: gain(frame), gained: gains(frame), tried: run.tried, skipped: run.skipped, leaves: run.leaves },
		}));
	};

	const { first, latest } = run;

	if (first === undefined || latest === undefined) return Result.err(run.failure ?? { kind: "ClientGone", phase: "dispatch" });
	const { ended: _firstEnded, ...head } = first;
	const step: InnerStep = { ...head, after: finish() };

	if (latest.ended !== undefined) step.ended = latest.ended;

	return Result.ok(step);
};
