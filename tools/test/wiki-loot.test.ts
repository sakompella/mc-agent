import { expect, test } from "bun:test";
import type { LootEntry, LootTable } from "../src/wiki/game-data.ts";
import { dropLine, tableDrops } from "../src/wiki/loot.ts";

const item = (name: string, conditions: LootEntry["conditions"] = []): LootEntry => ({ type: "minecraft:item", name, conditions });

const alternatives = (...children: LootEntry[]): LootTable => ({ pools: [{ entries: [{ type: "minecraft:alternatives", children }] }] });

const linesOf = (table: LootTable): string[] => tableDrops(table, new Map()).map(dropLine);

const SHEARS = { condition: "minecraft:match_tool", predicate: { items: "minecraft:shears" } };

const SILK_TOUCH = { condition: "minecraft:match_tool", predicate: { predicates: { "minecraft:enchantments": [{ enchantments: "minecraft:silk_touch" }] } } };

test("a drop with a chance of its own says which tools rule it out, as leaves and grass do", () => {
	const leaves = alternatives(
		item("oak_leaves", [{ condition: "minecraft:any_of", terms: [SHEARS, SILK_TOUCH] }]),
		item("oak_sapling", [{ condition: "minecraft:survives_explosion" }, { condition: "minecraft:table_bonus", chances: [0.05] }]),
	);

	expect(linesOf(leaves)).toEqual(["oak_leaves 1, with shears or Silk Touch", "oak_sapling 1, without shears or Silk Touch, 5% chance, higher with Fortune"]);
	expect(linesOf(alternatives(item("short_grass", [SHEARS]), item("wheat_seeds", [{ condition: "minecraft:random_chance", chance: 0.125 }])))).toEqual([
		"short_grass 1, with shears",
		"wheat_seeds 1, without shears, 12.5% chance",
	]);
});

test("choices between states of the block, not tools, read as they are", () => {
	const age = (value: string) => [{ condition: "minecraft:block_state_property", properties: { age: value } }];

	expect(linesOf(alternatives(item("wheat", age("7")), item("wheat_seeds", age("6")), item("dead_bush")))).toEqual(["wheat 1, when age=7", "wheat_seeds 1, when age=6", "dead_bush 1, otherwise"]);
});
