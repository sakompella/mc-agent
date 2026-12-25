import type { Milestone } from "../../sandbox/src/run-facts.ts";
import { advancement } from "./bench-scoring.ts";

/** The long-horizon tasks' verifiers and nudges (#164): done at the game's own advancement, each step on the way recorded when the player first has it. */

const DEEPER = { name: "we_need_to_go_deeper", advancement: "minecraft:story/enter_the_nether" };

export const NETHER_VERIFIER = advancement(DEEPER.advancement, [
	{ name: "stone_age", advancement: "minecraft:story/mine_stone" },
	{ name: "getting_an_upgrade", advancement: "minecraft:story/upgrade_tools" },
	{ name: "acquire_hardware", advancement: "minecraft:story/smelt_iron" },
	{ name: "isnt_it_iron_pick", advancement: "minecraft:story/iron_tools" },
	DEEPER,
]);

export const END_VERIFIER = advancement("minecraft:end/kill_dragon", [
	DEEPER,
	{ name: "a_terrible_fortress", advancement: "minecraft:nether/find_fortress" },
	{ name: "into_fire", advancement: "minecraft:nether/obtain_blaze_rod" },
	{ name: "eye_spy", advancement: "minecraft:story/follow_ender_eye" },
	{ name: "the_end", advancement: "minecraft:story/enter_the_end" },
	{ name: "free_the_end", advancement: "minecraft:end/kill_dragon" },
]);

const ENTER_NETHER: Milestone = { title: "We Need to Go Deeper", needs: "build an obsidian portal frame, light it with flint and steel and step in" };

/** The advancements on the way to the Nether, as the game's chat names them. */
export const NETHER_MILESTONES: ReadonlyArray<Milestone> = [
	{ title: "Stone Age", needs: "mine stone with a pickaxe" },
	{ title: "Getting an Upgrade", needs: "make a stone pickaxe" },
	{ title: "Acquire Hardware", needs: "smelt an iron ingot in a furnace" },
	{ title: "Isn't It Iron Pick", needs: "make an iron pickaxe" },
	ENTER_NETHER,
];

/** The advancements on the way to the dragon, as the game's chat names them. */
export const END_MILESTONES: ReadonlyArray<Milestone> = [
	ENTER_NETHER,
	{ title: "A Terrible Fortress", needs: "find a Nether fortress and step inside" },
	{ title: "Into Fire", needs: "kill a blaze for its rod" },
	{ title: "Eye Spy", needs: "throw an eye of ender, made of blaze powder and an ender pearl, and follow it" },
	{ title: "The End?", needs: "fill the stronghold's end portal frame with eyes of ender and jump in" },
	{ title: "Free the End", needs: "kill the Ender Dragon" },
];
