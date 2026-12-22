import { isHazard } from "./hazards.ts";
import { equip } from "./menus.ts";
import { MINE_MS, mineStep } from "./mining.ts";
import { heldStep, seenOf } from "./steps.ts";
import { bestTool } from "./tools.ts";
import { budget, counted, end, gain, gainOf, type GatherRun, heldNames, skip, take, total, watch } from "./gather-run.ts";
import type { Changed, Observation } from "./public.ts";

/** How long the pickup walk lasts, from the distance of the block: this much per block of it, and a floor and a ceiling. */
const PICKUP_BASE_MS = 400;

const PICKUP_PER_BLOCK_MS = 250;

const PICKUP_MAX_MS = 2500;

/** How long `mine` waits for the drop to reach the inventory before `gather` walks onto it. */
const MINE_PICKUP_MS = 600;

/** How mining one block ended: its drop picked up, the block given up, the crosshair off it before it was mined, or the run ended. */
type Mined = "got" | "skipped" | "retry" | "stopped";

/** What the inventory gained in `changed`, as the gather counts it. */
const gainIn = (run: GatherRun, changed: Changed): number => total(gainOf(changed.inventory).filter((gained) => counted(run, gained)));

/** Selects the best tool held for the block unless it is selected already; with none held for a block that needs one, gives the block up and ends the gather. */
const equipBest = async (run: GatherRun): Promise<Exclude<Mined, "got" | "retry"> | "equipped"> => {
	const tool = run.plan === undefined ? undefined : bestTool(run.plan, heldNames(run.now));

	if (run.plan?.required === true && tool === undefined) {
		skip(run, "no-tool", run.now);
		end(run, "no-target");

		return "skipped";
	}

	if (tool !== undefined && run.now.hotbar?.slots[run.now.hotbar.selected]?.name !== tool) {
		const equipped = await take(run, await equip(run.kit, tool, { guards: run.guards, signal: run.signal }));

		if (equipped === null) return "stopped";
		const seen = await watch(run);

		if (seen === null) return "stopped";
		run.last = seenOf(seen);
	}

	return "equipped";
};

/** Walks onto the drop of the block mined from `away` blocks off, until the inventory gains something: whether it got the drop, or else gave the block up. */
const pickUp = async (run: GatherRun, seen: Observation, held: number, away: number | undefined): Promise<Mined> => {
	const ms = Math.min(PICKUP_MAX_MS, PICKUP_BASE_MS + (away ?? 2) * PICKUP_PER_BLOCK_MS);

	const walked = await take(
		run,
		await heldStep(
			run.kit,
			seen,
			{ keys: { forward: 1, strafe: 0 }, walks: true },
			{ maxMs: budget(run, ms), guards: run.guards, signal: run.signal, needs: [], until: ({ changed }) => gainIn(run, changed) > 0 },
		),
	);

	if (walked === null) return "stopped";
	const after = await watch(run);

	if (after === null) return "stopped";

	if (gain(run, after) > held) return "got";
	skip(run, walked.isOk() && isHazard(walked.value.endedBy) ? walked.value.endedBy : "no-pickup", after, undefined, away);

	return "skipped";
};

/** Mines the block under the crosshair with the best tool held, and walks onto its drop if it was not picked up. */
export const mine = async (run: GatherRun): Promise<Mined> => {
	const held = gain(run, run.now);
	const away = run.now.crosshair?.kind === "target" ? run.now.crosshair.blocks : undefined;
	const equipped = await equipBest(run);

	if (equipped !== "equipped") return equipped;
	const need = run.count - held;

	const mined = await take(
		run,
		await mineStep(run.kit, { maxMs: budget(run, MINE_MS), pickupMs: MINE_PICKUP_MS, guards: run.guards, signal: run.signal }, ({ changed }) => gainIn(run, changed) >= need),
	);

	if (mined === null) return "stopped";

	if (mined.isErr()) {
		if (mined.error.kind === "NoTarget") return "retry";

		if (mined.error.kind === "WrongScreen") {
			if (mined.error.screen === "death" && run.guards?.death !== false) end(run, "death");
			else if (run.guards?.screen !== false) end(run, "screen");
		}

		end(run, "no-target");

		return "stopped";
	}

	const seen = await watch(run);

	if (seen === null) return "stopped";

	if (gain(run, seen) > held) return "got";

	if (mined.value.endedBy === "limit") {
		skip(run, "no-progress", seen, undefined, away);

		return "skipped";
	}

	return pickUp(run, seen, held, away);
};
