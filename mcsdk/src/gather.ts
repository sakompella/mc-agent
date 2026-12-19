import { Result } from "better-result";
import { approach } from "./gather-approach.ts";
import { mine } from "./gather-mine.ts";
import { ahead, candidates, end, gain, gains, type GatherRun, heldNames, inReach, next, note, over, skip, turn, watch } from "./gather-run.ts";
import { wrongScreen } from "./menus.ts";
import { aborted, type InnerStep, seenOf, type StepFacts, type StepKit, stepAfter, type Stepped } from "./steps.ts";
import { bestTool, leastTool, type ToolPlan, toolPlan } from "./tools.ts";
import type { Observation, PlumbingError } from "./public.ts";
import type { BotProblem, GatherOptions } from "./public-bot.ts";

/** `gather`'s `maxMs` when the caller gives none. */
const GATHER_MS = 60_000;

/** After this many skipped blocks nothing is left worth trying. */
const MAX_SKIPPED = 6;

/** A search with none in view turns this far at a time, as many times as it takes to come round. */
const SCAN_DEGREES = 60;

const SCAN_TURNS = 6;

/** Why a gather of `id` from `before` is refused before it sends anything, or null. */
const refusal = (before: Observation, id: string, plan: ToolPlan | undefined): BotProblem | null => {
	if (before.screen?.kind !== "game") return wrongScreen(before, "gather works from the game screen");

	if (before.crosshair === undefined && before.visibleSurfaces === undefined && before.around === undefined)
		return {
			kind: "NoTarget",
			phase: "validation",
			reason: "read-off",
			message: "the run has the crosshair, visibleSurfaces and around reads off, so gather has nothing to find a block by",
		};

	if (plan?.required === true && bestTool(plan, heldNames(before)) === undefined)
		return { kind: "NoItem", phase: "validation", item: leastTool(plan), message: `${id} drops nothing without a ${leastTool(plan)} or better, and none is held` };

	return null;
};

/** Turns once round looking for a block of `id`: the frame that shows one, or null when the run ended or there is none. */
const scan = async (run: GatherRun): Promise<Observation | null> => {
	for (let step = 0; step < SCAN_TURNS; step++) {
		const pitch = run.now.camera === undefined || Math.abs(run.now.camera.pitch) < 15 ? 0 : -run.now.camera.pitch;

		if (!(await turn(run, { yaw: SCAN_DEGREES, pitch }))) return null;
		const seen = await next(run);

		if (seen === null) return null;

		if (inReach(seen, run.id) || candidates(run, seen).length > 0 || ahead(run, seen)) return seen;
	}

	return null;
};

/** Goes for blocks of `id` one at a time, walking to each and mining it, until the gather has `count` or it ends. */
const collect = async (run: GatherRun): Promise<void> => {
	while (run.by === null && gain(run, run.now) < run.count) {
		if (await over(run, run.now)) break;

		if (run.skipped.length >= MAX_SKIPPED) {
			end(run, "no-target");
			break;
		}

		if (!inReach(run.now, run.id) && candidates(run, run.now).length === 0 && !ahead(run, run.now) && (run.now.around !== undefined || (await scan(run)) === null)) {
			end(run, "no-target");
			break;
		}

		run.tried += 1;

		if (!inReach(run.now, run.id)) {
			const approached = await approach(run);

			if (approached.kind === "stopped") break;

			if (approached.kind === "gave-up") {
				skip(run, approached.reason, run.now, approached.at);
				continue;
			}
		}

		if ((await mine(run)) === "stopped") break;

		if ((await watch(run)) === null) break;
	}
};

/** The gather's `after`: the frame once the player is at rest, with what it got, or the failure that ended it. */
const finish = async (run: GatherRun): Promise<Result<StepFacts, PlumbingError>> => {
	if (run.failure !== null) return Result.err(run.failure);
	const seen = await run.kit.observe();

	return seen.map((frame) => {
		const got = gain(run, frame);

		return {
			...stepAfter(run.before, frame, run.by ?? (got >= run.count ? "done" : "no-target")),
			gathered: { got, gained: gains(run, frame), tried: run.tried, skipped: run.skipped, leaves: run.leaves },
		};
	});
};

/**
 * Collects blocks of `id` from what the frames show; `after` carries what it got. See `Bot.gather`. It runs sub-steps in turn (turns, walks, an equip, mines) and ends as one step: the `Applied` it resolves
 * with is that of its first input, and its `after` once the player is at rest.
 */
export const gatherStep = async (kit: StepKit, id: string, { count = 1, maxMs = GATHER_MS, guards, until, signal }: GatherOptions): Promise<Stepped> => {
	if (signal?.aborted === true) return Result.err(aborted());
	const observed = await kit.observe();

	if (observed.isErr()) return Result.err(observed.error);
	const before = observed.value;
	const plan = toolPlan(id);
	const refused = refusal(before, id, plan);

	if (refused !== null) return Result.err(refused);

	const run: GatherRun = {
		kit,
		id,
		count,
		maxMs,
		guards,
		until,
		signal,
		plan,
		before,
		started: performance.now(),
		by: null,
		failure: null,
		skipped: [],
		bearings: [],
		tried: 0,
		leaves: 0,
		last: seenOf(before),
		now: before,
	};

	await collect(run);

	/** An input that is no input, for a run that sent none: it ended before it could. */
	if (run.first === undefined && run.failure === null) {
		const stopped = await kit.core.stop();

		if (stopped.isErr()) return Result.err(stopped.error);
		note(run, stopped.value);
	}

	const { first, latest } = run;

	if (first === undefined || latest === undefined) return Result.err(run.failure ?? { kind: "ClientGone", phase: "dispatch" });
	const { ended: _firstEnded, ...head } = first;
	const step: InnerStep = { ...head, after: finish(run) };

	if (latest.ended !== undefined) step.ended = latest.ended;

	return Result.ok(step);
};
