import { expect, test } from "bun:test";
import { parseBlockState } from "../src/world/block-state.ts";

test("block state strings parse into namespace, name and properties", () => {
	expect(parseBlockState("minecraft:oak_stairs[facing=east,half=bottom,shape=straight,waterlogged=false]")).toEqual({
		namespace: "minecraft",
		name: "oak_stairs",
		properties: { facing: "east", half: "bottom", shape: "straight", waterlogged: "false" },
	});
	expect(parseBlockState("minecraft:stone")).toEqual({ namespace: "minecraft", name: "stone", properties: {} });
	expect(parseBlockState("lamo:mystery")).toEqual({ namespace: "lamo", name: "mystery", properties: {} });
	expect(parseBlockState("water[level=3]")).toEqual({ namespace: "minecraft", name: "water", properties: { level: "3" } });
	expect(parseBlockState("minecraft:stone[broken")).toBeNull();
	expect(parseBlockState("minecraft:stone[=1]")).toBeNull();
	expect(parseBlockState("")).toBeNull();
});
