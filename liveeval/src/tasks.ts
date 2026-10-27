/**
 * An item of the early-game chain. `item` is an item id or a `#tag`, as `clear` takes it. `advancement` is one the same item grants,
 * which stays true after the item is used up.
 */
export interface Milestone {
	readonly name: string;
	readonly item: string;
	readonly advancement: string | null;
}

export const LOG: Milestone = { name: "log", item: "#minecraft:logs", advancement: null };

const PLANKS: Milestone = { name: "planks", item: "#minecraft:planks", advancement: null };

const CRAFTING_TABLE: Milestone = { name: "crafting_table", item: "minecraft:crafting_table", advancement: "minecraft:story/root" };

const WOODEN_PICKAXE: Milestone = { name: "wooden_pickaxe", item: "minecraft:wooden_pickaxe", advancement: null };

const COBBLESTONE: Milestone = { name: "cobblestone", item: "minecraft:cobblestone", advancement: "minecraft:story/mine_stone" };

const STONE_PICKAXE: Milestone = { name: "stone_pickaxe", item: "minecraft:stone_pickaxe", advancement: "minecraft:story/upgrade_tools" };

export const MILESTONES: ReadonlyArray<Milestone> = [LOG, PLANKS, CRAFTING_TABLE, WOODEN_PICKAXE, COBBLESTONE, STONE_PICKAXE];

/** An early-game task: it ends at `goal`, and `seconds` is its default time cap. */
export interface Task {
	readonly name: string;
	readonly objective: string;
	readonly goal: Milestone;
	readonly seconds: number;
}

export const TASKS = {
	table: { name: "table", objective: "Make a crafting table.", goal: CRAFTING_TABLE, seconds: 600 },
	pickaxe: { name: "pickaxe", objective: "Make a stone pickaxe.", goal: STONE_PICKAXE, seconds: 1800 },
} as const satisfies Record<string, Task>;

export type TaskName = keyof typeof TASKS;
