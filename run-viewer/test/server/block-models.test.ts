import { expect, test } from "bun:test";
import { blockModels } from "../../src/server/block-models.ts";

const FILES = new Map(
	Object.entries({
		"assets/minecraft/blockstates/stone.json": { variants: { "": { model: "minecraft:block/stone" } } },
		"assets/minecraft/models/block/stone.json": { parent: "minecraft:block/cube_all", textures: { all: "minecraft:block/stone" } },
		"assets/minecraft/models/block/cube_all.json": { parent: "block/cube", textures: { particle: "#all", down: "#all", up: "#all", north: "#all", east: "#all", south: "#all", west: "#all" } },
		"assets/minecraft/models/block/cube.json": {
			elements: [
				{
					from: [0, 0, 0],
					to: [16, 16, 16],
					faces: Object.fromEntries(["down", "up", "north", "south", "west", "east"].map((dir) => [dir, { texture: `#${dir}`, cullface: dir }])),
				},
			],
		},
		"assets/minecraft/blockstates/oak_log.json": {
			variants: { "axis=x": { model: "minecraft:block/oak_log_horizontal", x: 90, y: 90 }, "axis=y": { model: "minecraft:block/oak_log" } },
		},
		"assets/minecraft/models/block/oak_log_horizontal.json": {
			parent: "block/cube",
			textures: { up: "block/oak_log_top", down: "block/oak_log_top", north: "block/oak_log", south: "block/oak_log", west: "block/oak_log", east: "block/oak_log" },
		},
		"assets/minecraft/models/block/oak_log.json": { parent: "minecraft:block/cube_all", textures: { all: "minecraft:block/oak_log" } },
		"assets/minecraft/blockstates/furnace.json": { variants: { "facing=east,lit=false": { model: "minecraft:block/stone", y: 90 }, "facing=north,lit=false": { model: "minecraft:block/stone" } } },
		"assets/minecraft/blockstates/oak_leaves.json": { variants: { "": { model: "minecraft:block/oak_leaves" } } },
		"assets/minecraft/models/block/oak_leaves.json": { parent: "minecraft:block/cube_all", textures: { all: "minecraft:block/oak_leaves" } },
		"assets/minecraft/blockstates/short_grass.json": { variants: { "": { model: "minecraft:block/short_grass" } } },
		"assets/minecraft/models/block/short_grass.json": {
			textures: { cross: "block/short_grass" },
			elements: [
				{
					from: [0.8, 0, 8],
					to: [15.2, 16, 8],
					rotation: { origin: [8, 8, 8], axis: "y", angle: 45, rescale: true },
					shade: false,
					faces: { north: { uv: [0, 0, 16, 16], texture: "#cross", tintindex: 0 }, south: { uv: [0, 0, 16, 16], texture: "#cross", tintindex: 0 } },
				},
			],
		},
		"assets/minecraft/blockstates/oak_fence.json": {
			multipart: [
				{ apply: { model: "minecraft:block/stone" } },
				{ when: { north: "true" }, apply: { model: "minecraft:block/stone" } },
				{ when: { OR: [{ east: "true" }, { west: "true" }] }, apply: { model: "minecraft:block/stone" } },
			],
		},
	}),
);

const read = (path: string): Uint8Array | undefined => {
	const file = FILES.get(path);

	return file === undefined ? undefined : new TextEncoder().encode(JSON.stringify(file));
};

test("a full cube of an opaque block hides its neighbours, its faces lit by their facing", () => {
	const models = blockModels(read);
	const stone = models.bakedOf("stone");

	expect(stone?.occludes).toBe(true);
	expect(stone?.quads.map((quad) => [quad.cull, quad.light])).toEqual([
		["down", 0.5],
		["up", 1],
		["north", 0.8],
		["south", 0.8],
		["west", 0.6],
		["east", 0.6],
	]);
	expect(models.textures()).toEqual(["block/stone"]);
	expect(models.bakedOf("air")).toBeUndefined();
	expect(models.bakedOf("chest[facing=north]")).toBeUndefined();
});

test("a blockstate's turns move the faces and the sides that hide them: a log along x shows its rings east and west", () => {
	const models = blockModels(read);
	const log = models.bakedOf("oak_log[axis=x]");
	const rings = models.textures().indexOf("block/oak_log_top");
	const ringSides = log?.quads.filter((quad) => quad.texture === rings).map((quad) => quad.cull);

	expect(ringSides?.toSorted()).toEqual(["east", "west"]);
	expect(log?.quads.find((quad) => quad.cull === "east")?.corners.filter((_, index) => index % 3 === 0)).toEqual([1, 1, 1, 1]);
});

test("leaves never hide what is behind them; a plant is two crossed tinted faces no side hides, lit fully; water is a see-through box", () => {
	const models = blockModels(read);
	const grass = models.bakedOf("short_grass");

	expect(models.bakedOf("oak_leaves")?.occludes).toBe(false);
	expect(grass?.quads.map((quad) => [quad.cull, quad.tint, quad.light])).toEqual([
		[null, true, 1],
		[null, true, 1],
	]);
	expect(grass?.occludes).toBe(false);
	expect(models.bakedOf("water[level=0]")).toMatchObject({ translucent: true, occludes: false, fluid: "water" });
});

test("a multipart blockstate draws every piece whose condition holds", () => {
	const models = blockModels(read);

	expect(models.bakedOf("oak_fence[east=false,north=false,west=false]")?.quads).toHaveLength(6);
	expect(models.bakedOf("oak_fence[east=false,north=true,west=true]")?.quads).toHaveLength(18);
});

test("a placed block, whose change names no properties, is drawn as an upright log or in its first variant", () => {
	const models = blockModels(read);
	const upright = models.bakedOf("oak_log[axis=y]");

	expect(upright?.quads.length).toBeGreaterThan(0);
	expect(models.bakedOf("oak_log")?.quads).toEqual(upright?.quads ?? []);
	expect(models.bakedOf("furnace")?.quads).toHaveLength(6);
	expect(models.bakedOf("oak_log[axis=q]")).toBeUndefined();
});
