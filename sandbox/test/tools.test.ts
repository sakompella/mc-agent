import { expect, test } from "bun:test";
import { bestTool, leastTool, toolPlan } from "../../mcsdk/src/tools.ts";

test("a block that drops by hand needs no pickaxe, whatever its name has in common with one that does", () => {
	const byHand = ["glowstone", "redstone_lamp", "redstone_wire", "redstone_torch", "stone_button", "stone_pressure_plate", "rail", "powered_rail", "ice", "packed_ice", "pointed_dripstone"];

	expect(byHand.filter((block) => toolPlan(block)?.required === true)).toEqual([]);
	expect(["stone", "sandstone", "dripstone_block", "blackstone", "redstone_ore", "smooth_stone_slab"].filter((block) => toolPlan(block)?.required !== true)).toEqual([]);
});

test("the least pickaxe that makes a block drop is the game's", () => {
	const least = (block: string) => {
		const plan = toolPlan(block);

		return plan?.required === true ? leastTool(plan) : undefined;
	};

	expect(
		Object.fromEntries(
			["coal_ore", "redstone_block", "quartz_block", "magma_block", "iron_ore", "cut_copper", "waxed_exposed_copper_bulb", "gold_ore", "ancient_debris", "respawn_anchor"].map((block) => [
				block,
				least(block),
			]),
		),
	).toEqual({
		coal_ore: "wooden_pickaxe",
		redstone_block: "wooden_pickaxe",
		quartz_block: "wooden_pickaxe",
		magma_block: "wooden_pickaxe",
		iron_ore: "stone_pickaxe",
		cut_copper: "stone_pickaxe",
		waxed_exposed_copper_bulb: "stone_pickaxe",
		gold_ore: "iron_pickaxe",
		ancient_debris: "diamond_pickaxe",
		respawn_anchor: "diamond_pickaxe",
	});
});

test("a copper pickaxe is held for what a stone one harvests, and before it", () => {
	const plan = toolPlan("iron_ore");

	expect(plan === undefined ? undefined : bestTool(plan, ["stone_pickaxe", "copper_pickaxe", "golden_pickaxe"])).toBe("copper_pickaxe");
});
