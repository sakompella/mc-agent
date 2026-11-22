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

/** The place a recipe is done at: `crafting`, `furnace`, `stonecutter` and so on. */
export const placeOf = (recipe: Recipe): string => PLACE.get(recipe.kind) ?? recipe.kind;

const VERB: ReadonlyMap<string, string> = new Map([
	["crafting", "craft"],
	["furnace", "smelt"],
	["blast_furnace", "blast"],
	["smoker", "smoke"],
	["campfire", "cook"],
	["stonecutter", "cut"],
	["smithing_table", "smith"],
]);

/** What is done at a place, in the one word the pages lead with: `craft`, `smelt`, `blast`, `smoke`, `cook`, `cut` or `smith`. */
export const verbOfPlace = (place: string): string => VERB.get(place) ?? place;

const verbOf = (recipe: Recipe): string => verbOfPlace(placeOf(recipe));

/** What a recipe's text needs to name a slot: the data, to resolve tags to items, and the tags named so far, which `tags.md` lists. */
export interface RecipeContext {
	readonly data: GameData;
	readonly usedTags: Set<string>;
}

/** A slot as it reads in a recipe, and the line that says what a short name stands for, when it needs one. */
interface SlotName {
	readonly label: string;
	readonly legend: string | null;
}

const SHOWN_MEMBERS = 6;

const membersText = (members: ReadonlyArray<string>): string =>
	members.length <= SHOWN_MEMBERS ? members.join(", ") : `${members.slice(0, SHOWN_MEMBERS).join(", ")}, ... (${members.length} in all; tags.md)`;

/**
 * One slot, with tags resolved to items: a slot that only one item fits reads as that item (`iron_ingot` for `#iron_tool_materials`); a tag with several items reads `any planks` with the legend
 * `any planks: oak_planks, spruce_planks, ...`; a few alternatives read `a | b`, and many `any of 15` with a legend.
 */
const slotName = (context: RecipeContext, ingredient: Ingredient): SlotName => {
	const tags = ingredient.filter((entry) => entry.startsWith("#")).map((entry) => entry.slice(1));

	for (const tag of tags) context.usedTags.add(tag);
	const concrete = [...new Set(ingredient.flatMap((entry) => (entry.startsWith("#") ? context.data.tagMembers("item", entry.slice(1)) : [entry])))];

	if (concrete.length === 1) return { label: concrete[0] ?? "", legend: null };

	if (ingredient.length === 1 && tags.length === 1) {
		const label = `any ${tags[0]}`;

		return { label, legend: `${label}: ${membersText(concrete)}` };
	}

	if (concrete.length <= SHOWN_MEMBERS) return { label: concrete.join(" | "), legend: null };

	const label = `any of ${concrete.length}`;

	return { label, legend: `${label}: ${membersText(concrete)}` };
};

const legendLines = (names: ReadonlyArray<SlotName>, indent: string): string[] => [...new Set(names.flatMap((name) => (name.legend === null ? [] : [`${indent}${name.legend}`])))];

const countText = (recipe: Recipe): string => `${recipe.result.count} ${recipe.result.id}`;

const gridLines = (names: ReadonlyArray<ReadonlyArray<SlotName | null>>): string[] => {
	const cells = names.map((row) => row.map((name) => name?.label ?? "."));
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

/** The lines of a crafting recipe: `craft (where) makes N item`, the grid or the ingredients, then what each `any ...` stands for. */
export const craftingLines = (recipe: Recipe, context: RecipeContext): string[] => {
	const where = inventoryFit(recipe) ? "inventory or crafting_table" : "crafting_table";

	if (recipe.rows !== null) {
		const names = recipe.rows.map((row) => row.map((slot) => (slot === null ? null : slotName(context, slot))));

		return [
			`craft (${where}) makes ${countText(recipe)}:`,
			...gridLines(names),
			...legendLines(
				names.flat().flatMap((name) => (name === null ? [] : [name])),
				"  ",
			),
		];
	}

	const names = recipe.inputs.map((slot) => slotName(context, slot));

	return [`craft (${where}) makes ${countText(recipe)} from ${names.map((name) => name.label).join(" + ")}`, ...legendLines(names, "  ")];
};

const seconds = (ticks: number): string => `${Number((ticks / 20).toFixed(2))} s`;

/** The lines for the cooking recipes that make an item: one line per verb and time, listing what goes in, then what each `any ...` stands for. */
export const cookingLines = (recipes: ReadonlyArray<Recipe>, context: RecipeContext): string[] => {
	const groups = new Map<string, string[]>();
	const names: SlotName[] = [];

	for (const recipe of recipes) {
		const key = `${verbOf(recipe)} (${placeOf(recipe)}, ${seconds(recipe.cookingTicks ?? 0)} each)`;
		const inputs = recipe.inputs.map((slot) => slotName(context, slot));

		names.push(...inputs);
		groups.set(key, [...(groups.get(key) ?? []), ...inputs.map((name) => name.label)].toSorted());
	}

	return [...[...groups].map(([key, inputs]) => `${key}: ${inputs.join(", ")}`), ...legendLines(names, "  ")];
};

/** The lines for the stonecutter and smithing recipes that make an item. */
export const otherLines = (recipes: ReadonlyArray<Recipe>, context: RecipeContext): string[] =>
	recipes.flatMap((recipe) => {
		const names = recipe.inputs.map((slot) => slotName(context, slot));

		return [`${verbOf(recipe)} (${placeOf(recipe)}) makes ${countText(recipe)} from ${names.map((name) => name.label).join(" + ")}`, ...legendLines(names, "  ")];
	});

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
