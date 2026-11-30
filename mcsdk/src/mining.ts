import { Result } from "better-result";
import { wrongScreen } from "./menus.ts";
import { aborted, heldStep, PICKUP_MS, type StepKit, type Stepped } from "./steps.ts";
import type { Crosshair } from "./public.ts";
import type { BotRefusal, MineOptions, Until } from "./public-bot.ts";

/** `mine`'s `maxMs` when the caller gives none. */
export const MINE_MS = 10_000;

/** Whether the crosshair `from` one frame `to` another has left the block it was on: it names another block or nothing, or the block is out of reach. Its distance in whole blocks changing within reach does not say so. */
const leftTheBlock = (from: Crosshair, to: Crosshair): boolean =>
	from.kind !== to.kind || (from.kind === "target" && to.kind === "target" && (from.name !== to.name || (from.inReach === true && to.inReach === false)));

/** Why `mine` has no target: the crosshair is off, shows no block, or its block is out of reach. */
const noTarget = (target: Crosshair | undefined): BotRefusal =>
	target === undefined
		? { kind: "NoTarget", phase: "validation", reason: "read-off", message: "the run has the crosshair read off" }
		: target.kind === "target"
			? { kind: "NoTarget", phase: "validation", reason: "out-of-reach", message: "the block under the crosshair is out of reach" }
			: { kind: "NoTarget", phase: "validation", reason: "nothing", message: "nothing is under the crosshair" };

/** Holds attack on what the crosshair meets within reach until the crosshair names another block or nothing or the target leaves reach, or `stopWhen` holds, and waits for the drop. */
export const mineStep = async (kit: StepKit, { maxMs = MINE_MS, pickupMs = PICKUP_MS, guards, signal }: MineOptions, stopWhen?: Until): Promise<Stepped> => {
	if (signal?.aborted === true) return Result.err(aborted());
	const observed = await kit.observe();

	if (observed.isErr()) return Result.err(observed.error);
	const before = observed.value;
	const target = before.crosshair;

	if (before.screen?.kind !== "game") return Result.err(wrongScreen(before, "mine works from the game screen"));

	if (target === undefined || target.kind !== "target" || target.inReach === false) return Result.err(noTarget(target));

	return heldStep(
		kit,
		before,
		{ button: "attack", pickupMs },
		{
			maxMs,
			guards,
			signal,
			until: async (seen) => (seen.changed.crosshair !== undefined && leftTheBlock(seen.changed.crosshair.from, seen.changed.crosshair.to)) || (stopWhen !== undefined && (await stopWhen(seen))),
		},
	);
};
