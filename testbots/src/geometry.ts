/** A position in world coordinates. */
export type Point = { readonly x: number; readonly y: number; readonly z: number };

/** The point a fraction of the way from `from` to `to`. A bot standing there blocks a straight path between them. */
export const between = (from: Point, to: Point, fraction = 0.5): Point => ({
	x: from.x + (to.x - from.x) * fraction,
	y: from.y + (to.y - from.y) * fraction,
	z: from.z + (to.z - from.z) * fraction,
});

export const horizontalDistance = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.z - b.z);
