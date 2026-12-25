import type { Axis, Near, NearCell } from "./public.ts";

/** How many blocks ahead of the feet the guards look: the near ground has three. A step stops about a block after the read that ends it. */
const AHEAD = 3;

/** A drop is a fall of more than this many blocks, from the feet to the ground. */
const FALL = 3;

/** What the near ground shows on the way a walk goes. */
export type Hazard = "lava" | "water" | "drop";

/** The highest a near cell's ground can be, in blocks from the feet: its height, or the bound of a column with no ground that deep (`<=-8?`). */
const highest = (ground: string): number => Number(ground.replace(/^<=|\?$/g, ""));

export const isHazard = (end: string): end is Hazard => end === "lava" || end === "water" || end === "drop";

/** A column with a fluid in it is that fluid's hazard, never a drop: a fall into water does not hurt, and the pool's floor is not what the step stops for. */
export const cellHazard = (cell: NearCell | undefined, ahead: number, wading: boolean): Hazard | null => {
	if (cell === undefined) return null;

	if (cell.fluid === "lava") return "lava";

	if (cell.fluid === "water") return wading ? null : "water";

	return ahead > 0 && highest(cell.ground) < -FALL ? "drop" : null;
};

/** Whether the feet stand in lava: it is in their column, and the floor is no lower than they are. Lava over lower ground may be in a gap below the edge they stand on. */
export const standsInLava = (near: Near | undefined): boolean => near?.here.fluid === "lava" && highest(near.here.ground) >= 0;

/**
 * The first hazard the near ground shows on the way a walk goes, nearest first: lava, water (unless the feet are in water already) or ground more than `FALL` blocks below the feet.
 * It looks along each way a held move key walks (forward, back, left, right: a diagonal walk looks along both) and at the block under the feet. A column the read cannot
 * place the ground in is an upper bound, and only a bound below `-FALL` is a drop. Lava the feet stand in is no hazard of a walk when they stood in it in the look `before` too: the walk leads out of it.
 */
export const hazardAhead = (near: Near | undefined, { forward = 0, strafe = 0 }: { forward?: Axis; strafe?: Axis }, before?: Near): Hazard | null => {
	if (near === undefined) return null;
	const ways = [forward > 0 ? near.forward : null, forward < 0 ? near.back : null, strafe < 0 ? near.left : null, strafe > 0 ? near.right : null].filter((way) => way !== null);

	if (ways.length === 0) return null;
	const wading = near.here.fluid === "water";
	const underfoot = cellHazard(near.here, 0, wading);

	if (underfoot !== null && !(standsInLava(before) && standsInLava(near))) return underfoot;

	for (let ahead = 1; ahead <= AHEAD; ahead++) {
		for (const way of ways) {
			const hazard = cellHazard(way[ahead - 1], ahead, wading);

			if (hazard !== null) return hazard;
		}
	}

	return null;
};
