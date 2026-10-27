import { expect, test } from "bun:test";
import { milestones, VERIFIER } from "../src/early-game.ts";
import { TASKS } from "../src/tasks.ts";
import { feed, still } from "./scoring-fixtures.ts";

/** A player who gets each item in `held` at its time and keeps it, and each advancement in `granted` from its time on. */
const game =
	(held: Readonly<Record<string, number>>, granted: Readonly<Record<string, number>> = {}, usedUp: Readonly<Record<string, number>> = {}) =>
	(command: string, at: number): string => {
		const [, , item] = command.split(" ");
		const advancement = /advancements=\{(.+)=true\}/.exec(command)?.[1];

		if (advancement !== undefined) return at >= (granted[advancement] ?? Infinity) ? "Test passed" : "Test failed";

		return at >= (held[item ?? ""] ?? Infinity) && at < (usedUp[item ?? ""] ?? Infinity) ? "Found 1 matching item(s) on player lamo" : "No items were found on player lamo";
	};

test("the verifier digest is Python's", () => {
	expect(VERIFIER).toBe("early_game-7c45d8c20952");
});

test("the pickaxe is not done at the table, and the whole chain is timed at the first poll after each step", () => {
	const held = { "#minecraft:logs": 2.5, "#minecraft:planks": 4, "minecraft:crafting_table": 6, "minecraft:wooden_pickaxe": 9, "minecraft:cobblestone": 12, "minecraft:stone_pickaxe": 15 };
	const table = feed(milestones(TASKS.table), still(30, 1, [0, 0, 0]), game(held));
	const pickaxe = feed(milestones(TASKS.pickaxe), still(30, 1, [0, 0, 0]), game(held));

	expect([table.end, table.score.fields.time_to_done_s]).toEqual(["done", 6]);
	expect([pickaxe.end, pickaxe.score.fields.time_to_done_s]).toEqual(["done", 15]);
	expect(pickaxe.score.fields.milestones).toEqual({ log: 3, planks: 4, crafting_table: 6, wooden_pickaxe: 9, cobblestone: 12, stone_pickaxe: 15 });
});

test("an item made and used up between polls is still seen through its advancement, and an advancement is asked only when the item is not held", () => {
	const fed = feed(milestones(TASKS.table), still(5, 1, [0, 0, 0]), game({}, { "minecraft:story/root": 3 }));

	expect([fed.end, fed.score.fields.time_to_done_s]).toEqual(["done", 3]);
	expect(fed.commands.slice(0, 6)).toEqual([
		"clear lamo #minecraft:logs 0",
		"clear lamo #minecraft:planks 0",
		"clear lamo minecraft:crafting_table 0",
		"execute if entity @a[name=lamo,advancements={minecraft:story/root=true}]",
		"clear lamo minecraft:wooden_pickaxe 0",
		"clear lamo minecraft:cobblestone 0",
	]);
});

test("the time cap is the runner's: a run that is not done keeps the steps it saw", () => {
	const fed = feed(milestones(TASKS.pickaxe), still(10, 1, [0, 0, 0]), game({ "#minecraft:logs": 2 }, {}, { "#minecraft:logs": 4 }));

	expect([fed.end, fed.score.fields]).toEqual([undefined, { done: false, time_to_done_s: null, milestones: { log: 2 } }]);
});
