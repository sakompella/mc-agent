import { Result } from "better-result";
import { wrongScreen } from "./menus.ts";
import type { InnerStep, StepFacts, StepKit, Stepped } from "./steps.ts";
import { aborted, badArgument, heldStep, stepAfter, summed } from "./steps.ts";
import type { PlumbingError } from "./public.ts";
import type { Guards, SurfaceOptions, Until } from "./public-bot.ts";

/** How long `surface` goes on by default. */
export const SURFACE_MS = 15_000;

/** How long it only holds jump, which swims straight up, before it holds forward too. */
const RISE_MS = 2000;

/**
 * Swims to the surface: looks straight up, holds jump until the head is out of the water, and holds forward too once `RISE_MS` of jump alone have not
 * brought it out (a ceiling or an overhang over the head). The head is out when no air is shown (full) or the air rises; `until` is that, so it ends `until`, else `limit` at `maxMs`.
 * The `air` and `damage` guards are off unless `guards` turns them on, as the step is made for a player who is out of air, whom drowning hurts every second.
 */
export const surfaceStep = async (kit: StepKit, { maxMs = SURFACE_MS, guards, signal }: SurfaceOptions): Promise<Stepped> => {
	if (!Number.isSafeInteger(maxMs) || maxMs < 1) return Result.err(badArgument("maxMs", "maxMs is a positive safe integer"));

	if (signal?.aborted === true) return Result.err(aborted());
	const observed = await kit.observe();

	if (observed.isErr()) return Result.err(observed.error);
	const before = observed.value;

	if (before.screen?.kind !== "game") return Result.err(wrongScreen(before, "surface works from the game screen"));
	const started = performance.now();
	const kept: Guards = { air: false, damage: false, ...guards };

	if (before.camera !== undefined) {
		const aimed = await kit.core.aim({ yaw: before.camera.yaw, pitch: -90 });

		if (aimed.isErr()) return Result.err(aimed.error);
	}

	let lastAir = before.hud?.air;

	const out: Until = ({ state }) => {
		const air = state.hud?.air;
		const surfaced = air === undefined || (lastAir !== undefined && air > lastAir);

		lastAir = air;

		return surfaced;
	};

	const rising = await heldStep(kit, before, { keys: { forward: 0, strafe: 0, jump: true }, walks: false }, { until: out, needs: [], maxMs: Math.min(maxMs, RISE_MS), guards: kept, signal });

	if (rising.isErr()) return rising;
	const risen = await rising.value.after;
	const left = maxMs - (performance.now() - started);

	if (risen.isErr() || risen.value.endedBy !== "limit" || left < 1) return rising;
	const again = await kit.observe();

	if (again.isErr()) return Result.err(again.error);
	const pushing = await heldStep(kit, again.value, { keys: { forward: 1, strafe: 0, jump: true }, walks: false }, { until: out, needs: [], maxMs: Math.ceil(left), guards: kept, signal });

	if (pushing.isErr()) return pushing;

	const finish = async (): Promise<Result<StepFacts, PlumbingError>> => {
		const [first, second] = await Promise.all([rising.value.after, pushing.value.after]);

		if (first.isErr()) return Result.err(first.error);

		if (second.isErr()) return Result.err(second.error);
		const seen = await kit.observe();

		return seen.map((frame) => {
			const moved = summed([first.value.moved, second.value.moved]);

			return stepAfter(before, frame, second.value.endedBy, moved === undefined ? {} : { moved });
		});
	};

	const { ended: _first, ...head } = rising.value;
	const step: InnerStep = { ...head, after: finish() };

	if (pushing.value.ended !== undefined) step.ended = pushing.value.ended;

	return Result.ok(step);
};
