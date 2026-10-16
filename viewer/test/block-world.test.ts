import { expect, test } from "bun:test";
import { getSectionGeometry } from "../vendor/prismarine-viewer/models.js";
import type { BlockStates } from "../vendor/prismarine-viewer/models.js";
import { Vec3 } from "vec3";
import { BlockWorld } from "../src/world/block-world.ts";

const WATER_TEXTURE = { u: 0, v: 0, su: 1, sv: 1 };

const BLOCK_STATES: BlockStates = {
	water: { variants: { "": { model: { textures: { particle: WATER_TEXTURE }, elements: [], ao: false } } } },
	oak_stairs: {},
	bubble_column: { variants: { "": { model: { textures: {}, elements: [], ao: false } } } },
};

const AIR = { id: 0, state: "minecraft:air", solid: false, rgb: 0 };

/** A section holding `water` at (1,1,1) and `neighbour` at (2,1,1), meshed. Returns the x component of the normal of every face drawn. */
function faceNormalsX(neighbour: string, water = "minecraft:water[level=0]"): number[] {
	const world = new BlockWorld(BLOCK_STATES);
	const indices = new Uint16Array(4096);
	const at = (x: number, y: number, z: number): number => (y * 16 + z) * 16 + x;
	indices[at(1, 1, 1)] = 1;
	indices[at(2, 1, 1)] = 2;
	world.reset(0, 16);
	world.addPalette([AIR, { id: 1, state: water, solid: false, rgb: 0 }, { id: 2, state: neighbour, solid: false, rgb: 0 }]);
	world.setSection({ cx: 0, sy: 0, cz: 0, biome: "minecraft:plains", palette: Int32Array.from([0, 1, 2]), indices });

	const { normals } = getSectionGeometry(0, 0, 0, world, BLOCK_STATES);

	return Array.from({ length: normals.length / 12 }, (_, face) => normals[face * 12] ?? 0);
}

test("water has a face against a dry stairs block and none against a waterlogged one", () => {
	expect(faceNormalsX("minecraft:oak_stairs[facing=east,half=bottom,waterlogged=false]")).toContain(1);
	expect(faceNormalsX("minecraft:oak_stairs[facing=east,half=bottom,waterlogged=true]")).not.toContain(1);
});

test("a bubble column is drawn as water", () => {
	expect(faceNormalsX("minecraft:air", "minecraft:bubble_column[drag=true]")).toContain(1);
});

test("a column is loaded from its first section until it unloads, even with every section cleared", () => {
	const world = new BlockWorld(BLOCK_STATES);
	world.reset(0, 32);
	world.addPalette([AIR]);
	world.setSection({ cx: 0, sy: 0, cz: 0, biome: "minecraft:plains", palette: Int32Array.from([0]), indices: new Uint16Array(4096) });

	expect(world.getBlock(new Vec3(5, 20, 5))?.name).toBe("air");
	expect(world.getBlock(new Vec3(16, 5, 5))).toBeNull();
	world.clearSection(0, 0, 0);
	expect(world.getBlock(new Vec3(5, 5, 5))?.name).toBe("air");
	world.unloadColumn(0, 0);
	expect(world.getBlock(new Vec3(5, 5, 5))).toBeNull();
});
