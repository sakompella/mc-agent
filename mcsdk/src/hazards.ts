import { highest } from "./state.ts";
import type { Axis, Near, NearCell } from "./public.ts";

/** How many blocks ahead of the feet each guard looks, counting the block under the feet as 0: lava three, water two, a drop three. */
const AHEAD = { lava: 3, water: 2, drop: 3 } as const;

/** A drop is a fall of more than this many blocks, from the feet to the ground. */
const FALL = 3;

/** What the near ground shows on the way a walk goes. */
export type Hazard = "lava" | "water" | "drop";

const cellHazard = (cell: NearCell | undefined, ahead: number, wading: boolean): Hazard | null => {
	if (cell === undefined) return null;

	if (cell.fluid === "lava" && ahead <= AHEAD.lava) return "lava";

	if (cell.fluid === "water" && ahead <= AHEAD.water && !wading) return "water";
	const top = ahead === 0 ? null : highest(cell.ground);

	return top !== null && top < -FALL ? "drop" : null;
};

/**
 * The first hazard the near ground shows on the way a walk goes, nearest first: lava, water (unless the feet are in water already) or ground more than `FALL` blocks below the feet.
 * It looks along each way a held move key walks (forward, back, left, right: a diagonal walk looks along both) and at the block under the feet. A column the read cannot
 * place the ground in is an upper bound, and only a bound below `-FALL` is a drop.
 */
export const hazardAhead = (near: Near | undefined, { forward = 0, strafe = 0 }: { forward?: Axis; strafe?: Axis }): Hazard | null => {
	if (near === undefined) return null;
	const ways = [forward > 0 ? near.forward : null, forward < 0 ? near.back : null, strafe < 0 ? near.left : null, strafe > 0 ? near.right : null].filter((way) => way !== null);

	if (ways.length === 0) return null;
	const wading = near.here.fluid === "water";
	const underfoot = cellHazard(near.here, 0, wading);

	if (underfoot !== null) return underfoot;

	for (let ahead = 1; ahead <= AHEAD.drop; ahead++) {
		for (const way of ways) {
			const hazard = cellHazard(way[ahead - 1], ahead, wading);

			if (hazard !== null) return hazard;
		}
	}

	return null;
};
