import { highest } from "./state.ts";
import type { Axis, HeightGrid } from "./public.ts";

/** How many blocks ahead of the feet each guard looks, counting the block under the feet as 0: water two, a drop three, which the grid proves later (a pit's floor shows from a few blocks away only as bounds). */
const AHEAD = { water: 2, drop: 3 } as const;

/** A drop is a fall of more than this many blocks, from the feet to the ground. */
const FALL = 3;

/** What the height grid shows on the way a walk goes. */
export type Hazard = "water" | "drop";

/**
 * The first hazard the grid shows on the way a forward walk goes, nearest first: water, named by a cell (a fluid's surface has no height), or ground proved to be
 * more than `FALL` blocks below the feet. It looks at the centre row, and at the row beside it on the side the walk strafes to, for the block under the feet (when the grid has
 * the own column) and the `AHEAD` blocks ahead. A cell the rays did not see says nothing: near the player the rays reach the ground only when the camera is tilted down.
 * Walking back or only sideways looks at no cell, as the grid has none behind and none beside the feet.
 */
export const hazardAhead = (grid: HeightGrid | undefined, { forward = 0, strafe = 0 }: { forward?: Axis; strafe?: Axis }): Hazard | null => {
	if (grid === undefined || forward !== 1) return null;
	const rows = strafe < 0 ? [2, 1] : strafe > 0 ? [2, 3] : [2];
	const own = grid.from === 0;

	for (let ahead = own ? 0 : 1; ahead <= AHEAD.drop; ahead++) {
		const rank = ahead - (own ? 0 : 1);

		for (const row of rows) {
			if (ahead <= AHEAD.water && grid.names?.[row]?.[rank] === "water") return "water";
			const cell = grid.rows[row]?.[rank];
			const top = cell === null || cell === undefined ? null : highest(cell);

			if (top !== null && top < -FALL) return "drop";
		}
	}

	return null;
};
