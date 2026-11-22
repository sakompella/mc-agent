import { expect, test } from "bun:test";
import { decodeBlocks, meshesOf, pathSegments, sampleAt } from "../../src/view/world.ts";
import type { BlockModel, Track } from "../../src/wire.ts";

const face = (cull: BlockModel["quads"][number]["cull"], tint: boolean) => ({
	corners: [0, 1, 0, 1, 1, 0, 1, 1, 1, 0, 1, 1],
	uv: [0, 0, 1, 0, 1, 1, 0, 1],
	texture: 3,
	cull,
	light: 0.5,
	tint,
});

const models: ReadonlyArray<BlockModel> = [
	{ state: "grass", quads: [face("up", true), face("down", false)], tint: 0xff0000, translucent: false },
	{ state: "water", quads: [face(null, true)], tint: 0x0000ff, translucent: true },
];

const textures = Array.from({ length: 4 }, (_, index) => ({ name: `t${index}`, png: "" }));

test("only the faces whose side is open are drawn, tinted where the model tints them, see-through blocks apart", () => {
	const [opaque, translucent] = meshesOf({ models, textures }, Int16Array.from([2, 70, -1, 0, 0b10, 0, 64, 0, 1, 0]));

	expect([...opaque.positions.subarray(0, 3)]).toEqual([2, 71, -1]);
	expect(opaque.positions).toHaveLength(12);
	expect([...opaque.colors.subarray(0, 3)]).toEqual([0.5, 0, 0]);
	expect([...opaque.indices]).toEqual([0, 2, 1, 0, 3, 2]);
	expect([...opaque.uvs.subarray(0, 2)]).toEqual([0.5, 0.5]);
	expect(translucent.positions).toHaveLength(12);
	expect([...translucent.colors.subarray(0, 3)]).toEqual([0, 0, 0.5]);
});

test("blocks decode from base64 of little-endian 16-bit integers", () => {
	const blocks = Int16Array.from([-3, 70, 300, 2, 63]);

	expect([...decodeBlocks(Buffer.from(blocks.buffer).toString("base64"))]).toEqual([-3, 70, 300, 2, 63]);
});

const track: Track = {
	sampleS: 0.05,
	samples: [
		{ at: 0, x: 0, y: 70, z: 0 },
		{ at: 100, x: 1, y: 70, z: 0 },
		{ at: 200, x: 40, y: 70, z: 0 },
		{ at: 300, x: 41, y: 70, z: 0 },
	],
	deaths: [],
};

test("a player stands at the last sample at or before a time", () => {
	expect([-1, 0, 99, 100, 250, 1000].map((at) => sampleAt(track, at))).toEqual([-1, 0, 0, 1, 2, 3]);
});

test("a path is not drawn across a jump, and drawing up to a sample draws the segments that end by it", () => {
	expect(pathSegments(track)).toEqual([
		[
			[0, 1],
			[2, 3],
		],
		[0, 1, 1, 2],
	]);
});
