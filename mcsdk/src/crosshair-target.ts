import type { Crosshair } from "./public.ts";

/**
 * A crosshair as the mod and the broker send it. `targetChanges` is how often the block under it became another one, so it tells apart two blocks of one name at one
 * whole distance and says nothing of where either is. A mod older than it sends none.
 */
export type CountedCrosshair = Crosshair & { targetChanges?: number };

const counts = new WeakMap<Crosshair, number>();

/** Takes the count out of an observation the broker sent and keeps it here for `mine`, so that a program that prints what it observed does not print it. */
export const takeTargetChanges = ({ crosshair }: { crosshair?: CountedCrosshair }): void => {
	if (crosshair?.targetChanges === undefined) return;
	counts.set(crosshair, crosshair.targetChanges);
	delete crosshair.targetChanges;
};

/** Whether `from` and `to` were on two different blocks, by the counts sent with them; false where the mod sent none. */
export const onAnotherBlock = (from: Crosshair, to: Crosshair): boolean => counts.has(from) && counts.has(to) && counts.get(from) !== counts.get(to);
