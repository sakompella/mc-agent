import { expect, test } from "bun:test";
import { serverEvents } from "@lamo/liveeval/telemetry";
import type { Column } from "../../src/server/anvil.ts";
import type { Baked } from "../../src/server/block-models.ts";
import { changesOf, chunksNear, thinned, visibleBlocks } from "../../src/server/scene.ts";
import type { Track } from "../../src/wire.ts";

const cube = (occludes: boolean): Baked => ({
	quads: (["down", "up", "north", "south", "west", "east"] as const).map((cull) => ({ corners: [], uv: [], texture: 0, cull, light: 1, tint: false })),
	tint: 0,
	translucent: false,
	occludes,
	fluid: null,
});

const BAKED = new Map([
	["stone", cube(true)],
	["glass", cube(false)],
]);

/** One chunk at (0, 0) whose section 4 (y 64 to 79) holds `blocks`, keyed by `x,y,z`. */
const columnWith = (blocks: Readonly<Record<string, string>>): Column => {
	const palette = ["air", ...new Set(Object.values(blocks))];
	const indices = new Uint16Array(4096);

	for (const [at, state] of Object.entries(blocks)) {
		const [x = 0, y = 0, z = 0] = at.split(",").map(Number);
		indices[((y - 64) * 16 + z) * 16 + x] = palette.indexOf(state);
	}

	return { cx: 0, cz: 0, sections: new Map([[4, { palette, indices }]]) };
};

const decoded = (blocks: Int16Array) => Array.from({ length: blocks.length / 5 }, (_, index) => [...blocks.subarray(index * 5, index * 5 + 5)]);

test("a block buried on every side is not drawn; a drawn one says which sides are open, and glass hides nothing", () => {
	const blocks: Record<string, string> = {};

	for (let x = 4; x < 7; x += 1) for (let y = 70; y < 73; y += 1) for (let z = 4; z < 7; z += 1) blocks[`${x},${y},${z}`] = "stone";
	blocks["5,73,5"] = "glass";
	const index = (state: string) => (state === "stone" ? 0 : 1);
	const drawn = decoded(visibleBlocks([columnWith(blocks)], 0, [5, 5], (state) => BAKED.get(state), index));

	expect(drawn).toHaveLength(27);
	expect(drawn.some(([x, y, z]) => x === 0 && y === 71 && z === 0)).toBe(false);
	expect(drawn.find(([x, y, z]) => x === 0 && y === 72 && z === 0)).toEqual([0, 72, 0, 0, 0b000010]);
	expect(drawn.find(([x, y, z]) => x === -1 && y === 70 && z === -1)).toEqual([-1, 70, -1, 0, 0b010101]);
	expect(drawn.find(([, y]) => y === 73)).toEqual([0, 73, 0, 1, 0b111110]);
	expect(decoded(visibleBlocks([columnWith(blocks)], 72, [0, 0], (state) => BAKED.get(state), index))).toHaveLength(10);
});

const track = (samples: ReadonlyArray<readonly [at: number, x: number, z: number]>): Track => ({ sampleS: 0.05, samples: samples.map(([at, x, z]) => ({ at, x, y: 70, z })), deaths: [] });

test("a path keeps the samples that moved or came a while after, and the last", () => {
	const kept = thinned(
		track([
			[0, 0, 0],
			[50, 0.1, 0],
			[100, 0.4, 0],
			[2200, 0.4, 0],
			[2250, 0.4, 0.05],
		]),
	);

	expect(kept.samples.map((sample) => sample.at)).toEqual([0, 100, 2200, 2250]);
});

test("the chunks near the paths are those within two of a place a player stood, the first visited first", () => {
	const near = chunksNear([
		{ name: "a", run: "a", track: track([[0, 8, 8]]) },
		{ name: "b", run: "b", track: track([[10, 40, 8]]) },
	]);

	expect(near).toHaveLength(35);
	expect(near[0]).toEqual([-2, -2]);
	expect(near.at(-1)).toEqual([4, 2]);
});

test("blocks broken and placed are the team's, on the run's clock, a placed one with its model", () => {
	const events = serverEvents(
		[
			{ type: "block_break", block: "OAK_LOG", x: 1, y: 70, z: 2 },
			{ type: "block_place", block: "OAK_PLANKS", x: 1, y: 71, z: 2 },
			{ type: "block_place", block: "OAK_PLANKS", x: 1, y: 71, z: 2, player: "stranger" },
			{ type: "tick", x: 1, y: 70, z: 2 },
		]
			.map((fields) => JSON.stringify({ tick: 1, ms: 5000, player: "a", ...fields }))
			.join("\n"),
	);

	const changes = changesOf(events, new Set(["a"]), 1000, (state) => (state === "oak_planks" ? 7 : null));

	expect(changes).toEqual([
		{ at: 4000, player: "a", x: 1, y: 70, z: 2, placed: null },
		{ at: 4000, player: "a", x: 1, y: 71, z: 2, placed: 7 },
	]);
});
