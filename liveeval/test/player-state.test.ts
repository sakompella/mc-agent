import { expect, test } from "bun:test";
import { parseSnbt, restoreCommands } from "../src/player-state.ts";

const STATE = {
	dimension: "minecraft:bench_task",
	pos: [12.5, 70, -3.25] as const,
	rotation: [90, 15.5] as const,
	level: 3,
	progress: 0.5,
	inventory: '[{Slot: 0b, count: 1, id: "minecraft:iron_pickaxe", components: {"minecraft:damage": 12, "minecraft:custom_name": "Digger"}}, {Slot: 9b, count: 32, id: "minecraft:cobblestone"}]',
	equipment: '{head: {count: 1, id: "minecraft:iron_helmet"}, offhand: {count: 1, id: "minecraft:shield", components: {"!minecraft:food": {}}}}',
};

test("a carried player is put back where they stood, with each stack, its components as the server printed them, in its slot, and their experience", () => {
	expect(restoreCommands("lamo_b", STATE)).toEqual([
		"execute in minecraft:bench_task run tp lamo_b 12.5 70 -3.25 90 15.5",
		'item replace entity lamo_b hotbar.0 with minecraft:iron_pickaxe[minecraft:damage=12,minecraft:custom_name="Digger"] 1',
		"item replace entity lamo_b inventory.0 with minecraft:cobblestone 32",
		"item replace entity lamo_b armor.head with minecraft:iron_helmet 1",
		"item replace entity lamo_b weapon.offhand with minecraft:shield[!minecraft:food] 1",
		"xp set lamo_b 3 levels",
		"xp set lamo_b 6 points",
	]);
});

test("SNBT lists, nested compounds and quoted strings with brackets parse whole", () => {
	const parsed = parseSnbt('[{a: "x]}", b: [I; 1, 2]}, {}]');

	expect(parsed.kind === "list" ? parsed.items.length : -1).toBe(2);
});
