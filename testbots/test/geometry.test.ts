import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { between, horizontalDistance } from "../src/geometry.ts";

const coordinate = fc.double({ min: -1000, max: 1000, noNaN: true });

const point = fc.record({ x: coordinate, y: coordinate, z: coordinate });

describe("between", () => {
	test("the midpoint is as far from one end as from the other", () => {
		fc.assert(
			fc.property(point, point, (from, to) => {
				const middle = between(from, to);

				return Math.abs(horizontalDistance(from, middle) - horizontalDistance(middle, to)) < 1e-6;
			}),
		);
	});

	test("fractions 0 and 1 give the ends", () => {
		expect(between({ x: 1, y: 2, z: 3 }, { x: 5, y: 6, z: 7 }, 0)).toEqual({ x: 1, y: 2, z: 3 });
		expect(between({ x: 1, y: 2, z: 3 }, { x: 5, y: 6, z: 7 }, 1)).toEqual({ x: 5, y: 6, z: 7 });
	});
});
