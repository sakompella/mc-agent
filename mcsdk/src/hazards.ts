import type { Axis, Camera, InBlock, Near, NearCell } from "./public.ts";

/** How many blocks ahead of the feet the near ground reads, along each way. */
export const NEAR_CELLS = 3;

/** A drop is a fall of more than this many blocks, from the feet to the ground. */
const FALL = 3;

/** What the near ground shows on the way a walk goes. */
export type Hazard = "lava" | "water" | "drop";

/** The keys a walk holds that move the feet. */
type WalkWay = { forward?: Axis; strafe?: Axis };

/** The highest a near cell's ground can be, in blocks from the feet: its height, or the bound of a column with no ground that deep (`<=-8?`). */
const highest = (ground: string): number => Number(ground.replace(/^<=|\?$/g, ""));

export const isHazard = (end: string): end is Hazard => end === "lava" || end === "water" || end === "drop";

/**
 * A column with a fluid in it is that fluid's hazard, never a drop: a fall into water does not hurt, and the pool's floor is not what the step stops for.
 * With the feet in water (`here`), water is a hazard only where its floor lies deeper than theirs, so wading on through water as deep is not.
 */
export const cellHazard = (cell: NearCell | undefined, ahead: number, here: NearCell): Hazard | null => {
	if (cell === undefined) return null;

	if (cell.fluid === "lava") return "lava";

	if (cell.fluid === "water") return here.fluid === "water" && highest(cell.ground) >= highest(here.ground) ? null : "water";

	return ahead > 0 && highest(cell.ground) < -FALL ? "drop" : null;
};

/**
 * The first hazard the near ground shows on the way a walk goes, nearest first, up to `cells` blocks ahead: lava, water (only deeper water when the feet are in water already)
 * or ground more than `FALL` blocks below the feet. It looks along each way a held move key walks (forward, back, left, right: a diagonal walk looks along both) and at the
 * block under the feet. A column the read cannot place the ground in is an upper bound, and only a bound below `-FALL` is a drop.
 */
export const hazardAhead = (near: Near | undefined, { forward = 0, strafe = 0 }: WalkWay, cells = NEAR_CELLS): Hazard | null => {
	if (near === undefined) return null;
	const ways = [forward > 0 ? near.forward : null, forward < 0 ? near.back : null, strafe < 0 ? near.left : null, strafe > 0 ? near.right : null].filter((way) => way !== null);

	if (ways.length === 0) return null;
	const underfoot = cellHazard(near.here, 0, near.here);

	if (underfoot !== null) return underfoot;

	for (let ahead = 1; ahead <= Math.min(cells, NEAR_CELLS); ahead++) {
		for (const way of ways) {
			const hazard = cellHazard(way[ahead - 1], ahead, near.here);

			if (hazard !== null) return hazard;
		}
	}

	return null;
};

/** Where the feet were within their block and where the camera pointed, at one frame. */
type Placed = { inBlock?: InBlock; camera?: Camera };

/**
 * How far the feet went from `last` to `now`, in blocks, from where they are within their block: on an axis the walk goes along, the change is taken the way the keys walk,
 * which tells up to a block a poll; on an axis across it, the nearer way. Null when a frame does not say where the feet or the camera were.
 */
export const strideBetween = (last: Placed, now: Placed, { forward = 0, strafe = 0 }: WalkWay): number | null => {
	if (last.inBlock === undefined || now.inBlock === undefined || now.camera === undefined) return null;
	const yaw = (now.camera.yaw * Math.PI) / 180;
	const way = { x: -forward * Math.sin(yaw) - strafe * Math.cos(yaw), z: forward * Math.cos(yaw) - strafe * Math.sin(yaw) };

	const along = (axis: "x" | "z", from: InBlock, to: InBlock): number => {
		const change = to[axis] - from[axis];

		if (Math.abs(way[axis]) < 0.2) return change - Math.round(change);

		return way[axis] > 0 ? change - Math.floor(change) : change - Math.ceil(change);
	};

	return Math.hypot(along("x", last.inBlock, now.inBlock), along("z", last.inBlock, now.inBlock));
};

/**
 * How many blocks ahead the guards look after a poll whose feet went `stride` blocks: twice that (the walk until the next poll, and as far again while the stop takes), and a block more,
 * up to the near ground's `NEAR_CELLS`; all of them while the stride is not known.
 */
export const lookAhead = (stride: number | null): number => (stride === null ? NEAR_CELLS : Math.min(NEAR_CELLS, Math.ceil(2 * stride + 1)));
