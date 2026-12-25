import { Result } from "better-result";
import { onAnotherBlock } from "./crosshair-target.ts";
import { wrongScreen } from "./menus.ts";
import { aborted, heldStep, PICKUP_MS, type StepKit, type Stepped } from "./steps.ts";
import type { Changed, Crosshair } from "./public.ts";
import type { BotRefusal, MineOptions, Until } from "./public-bot.ts";

/** `mine`'s `maxMs` when the caller gives none. */
export const MINE_MS = 10_000;

/**
 * Whether the crosshair `from` the frame before the step `to` a later one shows the block it was on broken: it is on another block (`onAnotherBlock`), names another one or
 * nothing, the block is out of reach, or its distance grew, which is all a client that does not count the blocks shows of the next block of the same kind. The player does
 * not move while it mines, so a closer distance does not say so.
 */
const brokeTheBlock = (from: Crosshair, to: Crosshair): boolean =>
	from.kind !== to.kind ||
	onAnotherBlock(from, to) ||
	(from.kind === "target" &&
		to.kind === "target" &&
		(from.name !== to.name || (from.inReach === true && to.inReach === false) || (from.blocks !== undefined && to.blocks !== undefined && to.blocks > from.blocks)));

/** Whether the inventory gained an item since the frame before the step: a drop picked up. */
const gainedAny = (changed: Changed): boolean => changed.inventory.some(({ from, to }) => to !== undefined && (from === undefined || from.name !== to.name || to.count > from.count));

/** Why `mine` has no target: the crosshair is off, shows no block, or its block is out of reach. */
const noTarget = (target: Crosshair | undefined): BotRefusal =>
	target === undefined
		? { kind: "NoTarget", phase: "validation", reason: "read-off", message: "the run has the crosshair read off" }
		: target.kind === "target"
			? { kind: "NoTarget", phase: "validation", reason: "out-of-reach", message: "the block under the crosshair is out of reach" }
			: { kind: "NoTarget", phase: "validation", reason: "nothing", message: "nothing is under the crosshair" };

/** Holds attack on what the crosshair meets within reach until the first block breaks (`brokeTheBlock`, or the inventory gains an item), or `stopWhen` holds, and waits for the drop. */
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
			needs: ["crosshair"],
			ends: ({ crosshair }) => crosshair !== undefined && brokeTheBlock(target, crosshair),
			until: async (seen) => gainedAny(seen.changed) || (stopWhen !== undefined && (await stopWhen(seen))),
		},
	);
};
