import type { GameData, Ingredient, Recipe } from "./game-data.ts";

/** The place each kind of recipe is done at. */
const PLACE: ReadonlyMap<string, string> = new Map([
	["crafting_shaped", "crafting"],
	["crafting_shapeless", "crafting"],
	["crafting_transmute", "crafting"],
	["smelting", "furnace"],
	["blasting", "blast_furnace"],
	["smoking", "smoker"],
	["campfire_cooking", "campfire"],
	["stonecutting", "stonecutter"],
	["smithing_transform", "smithing_table"],
	["smithing_trim", "smithing_table"],
]);

/** The word for what uses an item in a recipe: `crafting`, `furnace`, `stonecutter` and so on. */
export const placeOf = (recipe: Recipe): string => PLACE.get(recipe.kind) ?? recipe.kind;

const TOO_MANY_ALTERNATIVES = 6;

/** One slot as text: `oak_planks`, a tag as `#planks`, alternatives as `a | b`, a long list of alternatives shortened. */
export const slotText = (ingredient: Ingredient, usedTags: Set<string>): string => {
	for (const entry of ingredient) if (entry.startsWith("#")) usedTags.add(entry.slice(1));

	if (ingredient.length > TOO_MANY_ALTERNATIVES) return `any of ${ingredient.length} (${ingredient.slice(0, 3).join(" | ")} ...)`;

	return ingredient.join(" | ");
};

const countText = (recipe: Recipe): string => `${recipe.result.count} ${recipe.result.id}`;

const gridLines = (rows: ReadonlyArray<ReadonlyArray<Ingredient | null>>, usedTags: Set<string>): string[] => {
	const cells = rows.map((row) => row.map((slot) => (slot === null ? "." : slotText(slot, usedTags))));
	const widths = (cells[0] ?? []).map((_, column) => Math.max(...cells.map((row) => (row[column] ?? "").length)));

	return cells.map(
		(row) =>
			`    ${row
				.map((cell, column) => cell.padEnd(widths[column] ?? 0))
				.join("  ")
				.trimEnd()}`,
	);
};

const inventoryFit = (recipe: Recipe): boolean => (recipe.rows === null ? recipe.inputs.length <= 4 : recipe.rows.length <= 2 && recipe.rows.every((row) => row.length <= 2));

/** The lines of a crafting recipe: a grid for a shaped one, a list for a shapeless one. */
export const craftingLines = (recipe: Recipe, usedTags: Set<string>): string[] => {
	const where = inventoryFit(recipe) ? "fits the 2x2 inventory grid, or a crafting_table" : "needs a crafting_table (3x3)";

	if (recipe.rows !== null) {
		return [`- shaped, ${where}, makes ${countText(recipe)}:`, "", ...gridLines(recipe.rows, usedTags), ""];
	}

	return [`- shapeless, ${where}, makes ${countText(recipe)}: ${recipe.inputs.map((slot) => slotText(slot, usedTags)).join(" + ")}`];
};

const seconds = (ticks: number): string => `${Number((ticks / 20).toFixed(2))} s`;

const COOKING_NAME: ReadonlyMap<string, string> = new Map([
	["smelting", "furnace (smelting)"],
	["blasting", "blast_furnace (blasting)"],
	["smoking", "smoker (smoking)"],
	["campfire_cooking", "campfire"],
]);

/** The lines for the cooking recipes that make an item: one line per place and time, listing what goes in. */
export const cookingLines = (recipes: ReadonlyArray<Recipe>, usedTags: Set<string>): string[] => {
	const groups = new Map<string, string[]>();

	for (const recipe of recipes) {
		const key = `${COOKING_NAME.get(recipe.kind) ?? recipe.kind}, ${seconds(recipe.cookingTicks ?? 0)} per item`;

		groups.set(key, [...(groups.get(key) ?? []), ...recipe.inputs.map((slot) => slotText(slot, usedTags))].toSorted());
	}

	return [...groups].map(([key, inputs]) => `- ${key}: ${inputs.join(", ")}`);
};

/** The lines for the stonecutter and smithing recipes that make an item. */
export const otherLines = (recipes: ReadonlyArray<Recipe>, usedTags: Set<string>): string[] =>
	recipes.map((recipe) => `- ${placeOf(recipe)}, makes ${countText(recipe)}: ${recipe.inputs.map((slot) => slotText(slot, usedTags)).join(" + ")}`);

const COOKING_KINDS = new Set(["smelting", "blasting", "smoking", "campfire_cooking"]);

const CRAFTING_KINDS = new Set(["crafting_shaped", "crafting_shapeless", "crafting_transmute"]);

/** The recipes that make an item, split by kind. */
export interface RecipesFor {
	readonly crafting: ReadonlyArray<Recipe>;
	readonly cooking: ReadonlyArray<Recipe>;
	readonly other: ReadonlyArray<Recipe>;
}

export const recipesFor = (data: GameData, item: string): RecipesFor => {
	const all = data.recipes.filter((recipe) => recipe.result.id === item);

	return {
		crafting: all.filter((recipe) => CRAFTING_KINDS.has(recipe.kind)),
		cooking: all.filter((recipe) => COOKING_KINDS.has(recipe.kind)),
		other: all.filter((recipe) => !CRAFTING_KINDS.has(recipe.kind) && !COOKING_KINDS.has(recipe.kind)),
	};
};

/** For each item, the recipes it goes into (a tag in a slot counts for every item in the tag), as result ids with the places they are made at. */
export const usedInIndex = (data: GameData): Map<string, Map<string, Set<string>>> => {
	const index = new Map<string, Map<string, Set<string>>>();

	for (const recipe of data.recipes) {
		const members = new Set(recipe.inputs.flatMap((slot) => slot.flatMap((entry) => (entry.startsWith("#") ? data.tagMembers("item", entry.slice(1)) : [entry]))));

		for (const member of members) {
			const results = index.get(member) ?? new Map<string, Set<string>>();

			results.set(recipe.result.id, (results.get(recipe.result.id) ?? new Set<string>()).add(placeOf(recipe)));
			index.set(member, results);
		}
	}

	return index;
};
