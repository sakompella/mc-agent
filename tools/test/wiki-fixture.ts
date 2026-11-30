import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * A small game, written by hand in the layout of the game's jar and of `tools/src/game-files.ts`'s work directory (`generated/reports/`), with the `minecraft-data` block files in `block-data/`.
 * Its numbers are made up where no page depends on them.
 */
const PLANKS = ["oak_planks", "spruce_planks", "birch_planks", "jungle_planks", "acacia_planks", "dark_oak_planks", "mangrove_planks", "cherry_planks"];

const id = (name: string): string => `minecraft:${name}`;

const silkTouch = { condition: "minecraft:match_tool", predicate: { predicates: { "minecraft:enchantments": [{ enchantments: "minecraft:silk_touch" }] } } };

const pickaxe = (speed: number, tier: string) => ({
	components: {
		"minecraft:max_stack_size": 1,
		"minecraft:max_damage": tier === "iron" ? 250 : 131,
		"minecraft:attribute_modifiers": [
			{ type: "minecraft:attack_damage", amount: tier === "iron" ? 3 : 2 },
			{ type: "minecraft:attack_speed", amount: -2.8 },
		],
		"minecraft:tool": {
			rules: [
				{ blocks: `#minecraft:incorrect_for_${tier}_tool`, correct_for_drops: false },
				{ blocks: "#minecraft:mineable/pickaxe", correct_for_drops: true, speed },
			],
		},
	},
});

const plain = { components: {} };

/** The game's files of the jar, as JSON text: `version.json`, `data/minecraft/` and `assets/minecraft/`. */
export const GAME_FILES: ReadonlyMap<string, string> = new Map(
	(
		[
			["version.json", { id: "1.21.11" }],
			["assets/minecraft/lang/en_us.json", { "item.minecraft.iron_pickaxe": "Iron Pickaxe", "block.minecraft.iron_ore": "Iron Ore", "entity.minecraft.cow": "Cow", "menu.quit": "Quit Game" }],
			["data/minecraft/dimension_type/overworld.json", { min_y: -64, height: 384, monster_spawn_light_level: { max_inclusive: 0 } }],
			[
				"data/minecraft/recipe/iron_pickaxe.json",
				{ type: "minecraft:crafting_shaped", pattern: ["XXX", " # ", " # "], key: { X: "#minecraft:iron_tool_materials", "#": "minecraft:stick" }, result: { id: id("iron_pickaxe") } },
			],
			["data/minecraft/recipe/stick.json", { type: "minecraft:crafting_shaped", pattern: ["#", "#"], key: { "#": "#minecraft:planks" }, result: { id: id("stick"), count: 4 } }],
			["data/minecraft/recipe/oak_planks.json", { type: "minecraft:crafting_shapeless", ingredients: ["#minecraft:oak_logs"], result: { id: id("oak_planks"), count: 4 } }],
			["data/minecraft/recipe/iron_ingot_from_iron_block.json", { type: "minecraft:crafting_shapeless", ingredients: ["minecraft:iron_block"], result: { id: id("iron_ingot"), count: 9 } }],
			["data/minecraft/recipe/iron_ingot_from_smelting_raw_iron.json", { type: "minecraft:smelting", ingredient: "minecraft:raw_iron", cookingtime: 200, result: { id: id("iron_ingot") } }],
			["data/minecraft/recipe/iron_ingot_from_blasting_raw_iron.json", { type: "minecraft:blasting", ingredient: "minecraft:raw_iron", cookingtime: 100, result: { id: id("iron_ingot") } }],
			["data/minecraft/recipe/cooked_beef.json", { type: "minecraft:smelting", ingredient: "minecraft:beef", cookingtime: 200, result: { id: id("cooked_beef") } }],
			["data/minecraft/recipe/cooked_beef_from_smoking.json", { type: "minecraft:smoking", ingredient: "minecraft:beef", cookingtime: 100, result: { id: id("cooked_beef") } }],
			["data/minecraft/tags/item/planks.json", { values: PLANKS.map(id) }],
			["data/minecraft/tags/item/oak_logs.json", { values: [id("oak_log"), id("oak_wood")] }],
			["data/minecraft/tags/item/logs_that_burn.json", { values: ["#minecraft:oak_logs"] }],
			["data/minecraft/tags/item/iron_tool_materials.json", { values: [id("iron_ingot")] }],
			["data/minecraft/tags/block/mineable/pickaxe.json", { values: [id("stone"), id("iron_ore")] }],
			["data/minecraft/tags/block/needs_stone_tool.json", { values: [id("iron_ore")] }],
			[
				"data/minecraft/loot_table/blocks/iron_ore.json",
				{
					pools: [
						{
							rolls: 1,
							entries: [
								{
									type: "minecraft:alternatives",
									children: [
										{ type: "minecraft:item", name: id("iron_ore"), conditions: [silkTouch] },
										{ type: "minecraft:item", name: id("raw_iron"), functions: [{ function: "minecraft:apply_bonus" }, { function: "minecraft:explosion_decay" }] },
									],
								},
							],
						},
					],
				},
			],
			[
				"data/minecraft/loot_table/blocks/stone.json",
				{ pools: [{ rolls: 1, conditions: [{ condition: "minecraft:survives_explosion" }], entries: [{ type: "minecraft:item", name: id("cobblestone") }] }] },
			],
			[
				"data/minecraft/loot_table/blocks/oak_leaves.json",
				{ pools: [{ rolls: 1, entries: [{ type: "minecraft:item", name: id("oak_sapling"), conditions: [{ condition: "minecraft:table_bonus", chances: [0.05, 0.0625] }] }] }] },
			],
			[
				"data/minecraft/loot_table/entities/cow.json",
				{
					pools: [
						{
							rolls: 1,
							entries: [
								{
									type: "minecraft:item",
									name: id("leather"),
									functions: [{ function: "minecraft:set_count", count: { type: "minecraft:uniform", min: 0, max: 2 } }, { function: "minecraft:enchanted_count_increase" }],
								},
							],
						},
						{
							rolls: 1,
							entries: [
								{
									type: "minecraft:item",
									name: id("beef"),
									functions: [{ function: "minecraft:set_count", count: { type: "minecraft:uniform", min: 1, max: 3 } }, { function: "minecraft:furnace_smelt" }],
								},
							],
						},
					],
				},
			],
			[
				"data/minecraft/loot_table/entities/zombie.json",
				{
					pools: [
						{ rolls: 1, entries: [{ type: "minecraft:item", name: id("rotten_flesh") }] },
						{
							rolls: 1,
							conditions: [{ condition: "minecraft:killed_by_player" }, { condition: "minecraft:random_chance_with_enchanted_bonus", unenchanted_chance: 0.025 }],
							entries: [{ type: "minecraft:item", name: id("iron_ingot") }],
						},
					],
				},
			],
			[
				"data/minecraft/worldgen/configured_feature/ore_iron.json",
				{ type: "minecraft:ore", config: { size: 9, targets: [{ state: { Name: id("iron_ore") } }, { state: { Name: id("deepslate_iron_ore") } }] } },
			],
			[
				"data/minecraft/worldgen/placed_feature/ore_iron_upper.json",
				{
					feature: id("ore_iron"),
					placement: [
						{ type: "minecraft:count", count: 90 },
						{ type: "minecraft:height_range", height: { type: "minecraft:trapezoid", min_inclusive: { absolute: 80 }, max_inclusive: { absolute: 384 } } },
					],
				},
			],
			[
				"data/minecraft/worldgen/biome/plains.json",
				{
					features: [[], [id("ore_iron_upper")]],
					spawners: { creature: [{ type: id("cow"), minCount: 4, maxCount: 4 }], monster: [{ type: id("zombie"), minCount: 4, maxCount: 4 }] },
				},
			],
			["data/minecraft/worldgen/biome/desert.json", { features: [[id("ore_iron_upper")]], spawners: { monster: [{ type: id("zombie"), minCount: 4, maxCount: 4 }] } }],
		] as const
	).map(([path, value]) => [path, JSON.stringify(value)] as const),
);

/** The data generator's item report, `generated/reports/items.json`. */
const ITEMS_REPORT = {
	[id("iron_pickaxe")]: pickaxe(6, "iron"),
	[id("stone_pickaxe")]: pickaxe(4, "stone"),
	[id("iron_ingot")]: plain,
	[id("oak_planks")]: plain,
	[id("stick")]: plain,
	[id("cooked_beef")]: { components: { "minecraft:food": { nutrition: 8, saturation: 12.8 } } },
};

/** The `minecraft-data` package's `blocks.json` and `items.json`, which name the tools that harvest a block by item number. */
const BLOCK_DATA = {
	"items.json": [
		{ id: 1, name: "stone_pickaxe" },
		{ id: 2, name: "iron_pickaxe" },
	],
	"blocks.json": [
		{ name: "stone", hardness: 1.5, resistance: 6, harvestTools: { 1: true, 2: true } },
		{ name: "iron_ore", hardness: 3, resistance: 3, harvestTools: { 1: true, 2: true } },
		{ name: "oak_leaves", hardness: 0.2, resistance: 0.2 },
	],
};

const writeText = (path: string, text: string): void => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
};

/** Writes the game files, the item report and the block data below `root`. */
export const writeWikiFixture = (root: string): void => {
	for (const [path, text] of GAME_FILES) writeText(join(root, path), text);

	writeText(join(root, "generated", "reports", "items.json"), JSON.stringify(ITEMS_REPORT));

	for (const [name, value] of Object.entries(BLOCK_DATA)) writeText(join(root, "block-data", name), JSON.stringify(value));
};
