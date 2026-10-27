import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { compose, tiles } from "../../src/view/bluemap.ts";

const corner = gs.integers({ minValue: -60, maxValue: 60 }),
	span = gs.integers({ minValue: 1, maxValue: 25 });

// What BlueMap's LowresLayer.set writes for a block: its own tile's pixel, and the extra column or row of the tiles west and north.
function render(size: number, blocks: readonly { x: number; z: number; rgba: readonly number[]; height: number }[]): Map<string, Uint8ClampedArray> {
	const images = new Map<string, Uint8ClampedArray>(),
		row = size + 1;

	const write = (tx: number, tz: number, px: number, pz: number, rgba: readonly number[], height: number): void => {
		const key = `${tx},${tz}`,
			image = images.get(key) ?? new Uint8ClampedArray(row * row * 2 * 4);

		images.set(key, image);
		image.set(rgba, (pz * row + px) * 4);
		image.set([9, (height >> 8) & 0xff, height & 0xff, 255], ((row + pz) * row + px) * 4);
	};

	for (const { x, z, rgba, height } of blocks) {
		const tx = Math.floor(x / size),
			tz = Math.floor(z / size),
			px = x - tx * size,
			pz = z - tz * size;

		write(tx, tz, px, pz, rgba, height);

		if (px === 0) write(tx - 1, tz, size, pz, rgba, height);

		if (pz === 0) write(tx, tz - 1, px, size, rgba, height);

		if (px === 0 && pz === 0) write(tx - 1, tz - 1, size, size, rgba, height);
	}

	return images;
}

test("each block of the map is the block BlueMap rendered there, shaded by its slope to the east and south", () => {
	hegel.test((tc) => {
		const size = tc.draw(gs.integers({ minValue: 2, maxValue: 12 }));
		const box = { x0: tc.draw(corner), z0: tc.draw(corner), x1: 0, z1: 0 };
		box.x1 = box.x0 + tc.draw(span);
		box.z1 = box.z0 + tc.draw(span);
		const heights = tc.draw(gs.arrays(gs.integers({ minValue: -64, maxValue: 319 }), { minSize: 1, maxSize: 40 }));
		const heightAt = (x: number, z: number): number => heights[Math.abs(x * 31 + z * 17) % heights.length] ?? 0;
		const rgbaAt = (x: number, z: number): number[] => [(x * 37) & 0xff, (z * 59) & 0xff, (x + z) & 0xff, 255];
		const blocks = [];

		for (let z = box.z0; z <= box.z1; z++) for (let x = box.x0; x <= box.x1; x++) blocks.push({ x, z, rgba: rgbaAt(x, z), height: heightAt(x, z) });
		const images = render(size, blocks);
		const map = compose(box, size, ({ tx, tz }) => images.get(`${tx},${tz}`));

		const expected = new Uint8ClampedArray(map.length),
			width = box.x1 - box.x0;

		for (let z = box.z0; z < box.z1; z++) {
			for (let x = box.x0; x < box.x1; x++) {
				const slope = 2 * heightAt(x, z) - heightAt(x + 1, z) - heightAt(x, z + 1),
					shade = 255 * Math.min(0.04, Math.max(-0.2, 0.06 * slope));

				expected.set(
					[
						...rgbaAt(x, z)
							.slice(0, 3)
							.map((c) => c + shade),
						255,
					],
					((z - box.z0) * width + x - box.x0) * 4,
				);
			}
		}

		expect(map).toEqual(expected);
		expect(new Set(tiles(box, size).map((t) => `${t.tx},${t.tz}`))).toEqual(
			new Set(blocks.flatMap((b) => (b.x < box.x1 && b.z < box.z1 ? [`${Math.floor(b.x / size)},${Math.floor(b.z / size)}`] : []))),
		);
	});
});

test("blocks on tiles BlueMap never rendered are clear", () => {
	const map = compose({ x0: -3, z0: -3, x1: 3, z1: 3 }, 4, () => undefined);

	expect(map.every((v) => v === 0)).toBe(true);
});
