import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Predicate } from "effect";
import type { DataSource } from "./source.ts";

/** A game id without its `minecraft:` prefix, as the SDK names things. */
export const bare = (id: string): string => id.replace(/^(#?)minecraft:/, "$1");

/** Acceptable stacks for one recipe slot: game ids, or a tag as `#name`. */
export type Ingredient = ReadonlyArray<string>;

export interface Stack {
	readonly id: string;
	readonly count: number;
}

export interface Recipe {
	/** The recipe file's name, which is unique. */
	readonly name: string;
	/** The recipe type without its prefix, such as `crafting_shaped`, `smelting` or `stonecutting`. */
	readonly kind: string;
	readonly result: Stack;
	/** For a shaped recipe, its rows of slots, null where a slot is empty. */
	readonly rows: ReadonlyArray<ReadonlyArray<Ingredient | null>> | null;
	/** Every filled slot, once each: for a shapeless recipe one entry per ingredient. */
	readonly inputs: ReadonlyArray<Ingredient>;
	readonly cookingTicks: number | null;
}

/** One condition or function of a loot table: the fields of the kinds the pages read, the rest of the data file dropped. */
export interface LootPart {
	readonly condition?: string;
	readonly function?: string;
	readonly predicate?: {
		readonly items?: string;
		readonly predicates?: { readonly "minecraft:enchantments"?: ReadonlyArray<{ readonly enchantments: string }> };
	};
	readonly terms?: ReadonlyArray<LootPart>;
	readonly term?: LootPart;
	readonly chance?: number;
	readonly unenchanted_chance?: number;
	readonly chances?: ReadonlyArray<number>;
	readonly properties?: Readonly<Record<string, string>>;
	readonly count?: number | NumberProvider;
}

export interface NumberProvider {
	readonly type?: string;
	readonly value?: number;
	readonly min?: number;
	readonly max?: number;
	readonly n?: number;
	readonly p?: number;
}

export interface LootEntry {
	readonly type: string;
	readonly name?: string;
	readonly value?: string;
	readonly children?: ReadonlyArray<LootEntry>;
	readonly conditions?: ReadonlyArray<LootPart>;
	readonly functions?: ReadonlyArray<LootPart>;
}

export interface LootPool {
	readonly rolls?: number | { readonly min?: number; readonly max?: number };
	readonly conditions?: ReadonlyArray<LootPart>;
	readonly entries: ReadonlyArray<LootEntry>;
}

export interface LootTable {
	readonly pools?: ReadonlyArray<LootPool>;
}

export interface ToolRule {
	/** The blocks the rule is for: game ids, or tags as `#name`. */
	readonly blocks: ReadonlyArray<string>;
	readonly correct_for_drops?: boolean;
	readonly speed?: number;
}

/** What the items report says of one item. */
export interface ItemFacts {
	readonly maxStack: number;
	readonly maxDamage: number | null;
	readonly attackDamage: number | null;
	readonly attackSpeed: number | null;
	readonly armor: number | null;
	readonly armorToughness: number | null;
	readonly equipSlot: string | null;
	readonly food: { readonly nutrition: number; readonly saturation: number } | null;
	readonly toolRules: ReadonlyArray<ToolRule>;
}

/** What the block data says of one block. */
export interface BlockFacts {
	readonly hardness: number;
	readonly resistance: number;
	/** The tools that make it drop its loot, null when any tool, or none, does. */
	readonly harvestTools: ReadonlyArray<string> | null;
}

/** One way world generation places an ore: a placed feature of the `ore_*` family. */
export interface OreVein {
	readonly feature: string;
	readonly blocks: ReadonlyArray<string>;
	readonly size: number;
	/** How many veins there are, as text (`90 per chunk`, or `1 per 9 chunks`). */
	readonly frequency: string;
	readonly spread: string;
	readonly lowestY: number;
	readonly highestY: number;
	readonly discardOnAirExposure: number;
	/** The biomes that have the feature, or null when nearly all of them do. */
	readonly onlyInBiomes: ReadonlyArray<string> | null;
}

export interface SpawnEntry {
	readonly category: string;
	readonly biomes: ReadonlyArray<string>;
	readonly groupSize: string;
}

export interface GameData {
	readonly version: string;
	readonly names: ReadonlyMap<string, string>;
	readonly recipes: ReadonlyArray<Recipe>;
	/** Loot tables by path below `loot_table/`, such as `blocks/stone`. */
	readonly lootTables: ReadonlyMap<string, LootTable>;
	readonly items: ReadonlyMap<string, ItemFacts>;
	readonly blocks: ReadonlyMap<string, BlockFacts>;
	readonly oreVeins: ReadonlyArray<OreVein>;
	/** The names of all biomes. */
	readonly biomes: ReadonlyArray<string>;
	/** The spawn entries of each mob (by id), from the biomes' spawner lists. */
	readonly spawns: ReadonlyMap<string, ReadonlyArray<SpawnEntry>>;
	readonly monsterSpawnLightMax: number;
	readonly worldMinY: number;
	readonly worldHeight: number;
	/** The ids in a tag (nested tags expanded), by kind (`item`, `block`) and tag name. */
	readonly tagMembers: (kind: string, tag: string) => ReadonlyArray<string>;
}

interface RawRecipe {
	readonly type: string;
	readonly key?: Readonly<Record<string, string | ReadonlyArray<string>>>;
	readonly pattern?: ReadonlyArray<string>;
	readonly ingredients?: ReadonlyArray<string | ReadonlyArray<string>>;
	readonly ingredient?: string | ReadonlyArray<string>;
	readonly input?: string | ReadonlyArray<string>;
	readonly material?: string | ReadonlyArray<string>;
	readonly template?: string | ReadonlyArray<string>;
	readonly base?: string | ReadonlyArray<string>;
	readonly addition?: string | ReadonlyArray<string>;
	readonly result?: { readonly id: string; readonly count?: number };
	readonly cookingtime?: number;
}

const ingredientOf = (raw: string | ReadonlyArray<string>): Ingredient => [raw].flat().map(bare);

interface Slots {
	readonly rows: Recipe["rows"];
	readonly inputs: Recipe["inputs"];
}

const slotsOf = (recipe: RawRecipe): Slots => {
	if (recipe.pattern !== undefined && recipe.key !== undefined) {
		const key = recipe.key;
		const rows = recipe.pattern.map((row) => [...row].map((symbol) => (symbol === " " || key[symbol] === undefined ? null : ingredientOf(key[symbol]))));
		const inputs = Object.values(key).map(ingredientOf);

		return { rows, inputs };
	}

	if (recipe.ingredients !== undefined) return { rows: null, inputs: recipe.ingredients.map(ingredientOf) };

	const single = [recipe.template, recipe.input, recipe.base, recipe.ingredient, recipe.material, recipe.addition].flatMap((slot) => (slot === undefined ? [] : [ingredientOf(slot)]));

	return { rows: null, inputs: single };
};

const recipeOf = (name: string, raw: RawRecipe): Recipe[] => {
	if (raw.result === undefined) return [];

	return [{ name, kind: bare(raw.type), result: { id: bare(raw.result.id), count: raw.result.count ?? 1 }, ...slotsOf(raw), cookingTicks: raw.cookingtime ?? null }];
};

const parseJson = <T>(text: string): T => JSON.parse(text);

const jsonFile = <T>(source: DataSource, path: string): T => {
	const text = source.read(path);

	if (text === null) throw new Error(`the data has no ${path}`);

	return parseJson(text);
};

const nameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1, -".json".length);

const filesOf = (source: DataSource, directory: string): ReadonlyArray<string> => source.list(directory).filter((path) => path.endsWith(".json"));

const below = (path: string, directory: string): string => path.slice(directory.length + 1, -".json".length);

interface RawToolRule {
	readonly blocks: string | ReadonlyArray<string>;
	readonly correct_for_drops?: boolean;
	readonly speed?: number;
}

interface RawItem {
	readonly components: {
		readonly "minecraft:max_stack_size"?: number;
		readonly "minecraft:max_damage"?: number;
		readonly "minecraft:food"?: { readonly nutrition: number; readonly saturation: number };
		readonly "minecraft:tool"?: { readonly rules: ReadonlyArray<RawToolRule> };
		readonly "minecraft:equippable"?: { readonly slot: string };
		readonly "minecraft:attribute_modifiers"?: ReadonlyArray<{ readonly type: string; readonly amount: number }>;
	};
}

const itemFactsOf = (raw: RawItem): ItemFacts => {
	const components = raw.components;
	const modifier = (type: string): number | null => components["minecraft:attribute_modifiers"]?.find((entry) => entry.type === `minecraft:${type}`)?.amount ?? null;

	return {
		maxStack: components["minecraft:max_stack_size"] ?? 64,
		maxDamage: components["minecraft:max_damage"] ?? null,
		attackDamage: modifier("attack_damage"),
		attackSpeed: modifier("attack_speed"),
		armor: modifier("armor"),
		armorToughness: modifier("armor_toughness"),
		equipSlot: components["minecraft:equippable"]?.slot ?? null,
		food: components["minecraft:food"] ?? null,
		toolRules: (components["minecraft:tool"]?.rules ?? []).map((rule) => ({ ...rule, blocks: [rule.blocks].flat().map(bare) })),
	};
};

interface MinecraftDataBlock {
	readonly name: string;
	readonly hardness: number | null;
	readonly resistance: number;
	readonly harvestTools?: Readonly<Record<string, boolean>>;
}

interface MinecraftDataItem {
	readonly id: number;
	readonly name: string;
}

interface HeightBound {
	readonly absolute?: number;
	readonly above_bottom?: number;
	readonly below_top?: number;
}

interface PlacedFeature {
	readonly feature: string;
	readonly placement: ReadonlyArray<{
		readonly type: string;
		readonly count?: number | { readonly min_inclusive: number; readonly max_inclusive: number };
		readonly chance?: number;
		readonly height?: { readonly type: string; readonly min_inclusive: HeightBound; readonly max_inclusive: HeightBound };
	}>;
}

interface ConfiguredOre {
	readonly type: string;
	readonly config: {
		readonly size?: number;
		readonly discard_chance_on_air_exposure?: number;
		readonly targets?: ReadonlyArray<{ readonly state: { readonly Name: string } }>;
	};
}

interface RawBiome {
	readonly features: ReadonlyArray<ReadonlyArray<string>>;
	readonly spawners: Readonly<Record<string, ReadonlyArray<{ readonly type: string; readonly minCount: number; readonly maxCount: number }>>>;
}

interface RawTag {
	readonly values: ReadonlyArray<string>;
}

const MOST_BIOMES = 40;

const loadOreVeins = (source: DataSource, worldMinY: number, worldHeight: number): OreVein[] => {
	const biomeFiles = filesOf(source, "data/minecraft/worldgen/biome").map((path) => ({ name: nameOf(path), features: jsonFile<RawBiome>(source, path).features.flat().map(bare) }));

	const at = (bound: HeightBound): number => bound.absolute ?? (bound.above_bottom === undefined ? worldMinY + worldHeight - (bound.below_top ?? 0) : worldMinY + bound.above_bottom);

	return filesOf(source, "data/minecraft/worldgen/placed_feature")
		.filter((path) => nameOf(path).startsWith("ore_"))
		.flatMap((path) => {
			const placed = jsonFile<PlacedFeature>(source, path);
			const configured = jsonFile<ConfiguredOre>(source, `data/minecraft/worldgen/configured_feature/${bare(placed.feature)}.json`);
			const count = placed.placement.find((step) => step.type === "minecraft:count")?.count;
			const chance = placed.placement.find((step) => step.type === "minecraft:rarity_filter")?.chance;
			const height = placed.placement.find((step) => step.type === "minecraft:height_range")?.height;

			if (height === undefined || (configured.type !== "minecraft:ore" && configured.type !== "minecraft:scattered_ore")) return [];

			return [
				{
					feature: nameOf(path),
					blocks: (configured.config.targets ?? []).map((target) => bare(target.state.Name)),
					size: configured.config.size ?? 0,
					frequency:
						count === undefined
							? chance === undefined
								? "1 per chunk"
								: `1 per ${chance} chunks`
							: Predicate.isNumber(count)
								? `${count} per chunk`
								: `${count.min_inclusive} to ${count.max_inclusive} per chunk`,
					spread: bare(height.type),
					lowestY: at(height.min_inclusive),
					highestY: at(height.max_inclusive),
					discardOnAirExposure: configured.config.discard_chance_on_air_exposure ?? 0,
					onlyInBiomes: ((having) => (having.length >= MOST_BIOMES ? null : having))(biomeFiles.filter((biome) => biome.features.includes(nameOf(path))).map((biome) => biome.name)),
				},
			];
		});
};

const loadSpawns = (source: DataSource): Map<string, SpawnEntry[]> => {
	const perMob = new Map<string, Map<string, { biomes: string[]; counts: Set<string> }>>();

	for (const path of filesOf(source, "data/minecraft/worldgen/biome")) {
		const biome = jsonFile<RawBiome>(source, path);

		for (const [category, entries] of Object.entries(biome.spawners)) {
			for (const entry of entries) {
				const categories = perMob.get(bare(entry.type)) ?? new Map<string, { biomes: string[]; counts: Set<string> }>();
				const found = categories.get(category) ?? { biomes: [], counts: new Set<string>() };

				found.biomes.push(nameOf(path));
				found.counts.add(entry.minCount === entry.maxCount ? String(entry.minCount) : `${entry.minCount}-${entry.maxCount}`);
				categories.set(category, found);
				perMob.set(bare(entry.type), categories);
			}
		}
	}

	return new Map(
		[...perMob].map(([mob, categories]) => [mob, [...categories].map(([category, { biomes, counts }]) => ({ category, biomes: biomes.toSorted(), groupSize: [...counts].toSorted().join(" or ") }))]),
	);
};

/**
 * Reads everything the pages are made of: `source` (the game's jar layout, as in `run/game-files`: recipes, loot tables, tags, worldgen, the English names), `reportsDirectory` with the data generator's `items.json`,
 * and `blockDataDirectory` with the `minecraft-data` package's `blocks.json` and `items.json` for 1.21.11 (block hardness and which tools harvest a block, which the game's data files do not hold).
 */
export const loadGameData = (source: DataSource, reportsDirectory: string, blockDataDirectory: string): GameData => {
	const version = jsonFile<{ readonly id: string }>(source, "version.json").id;
	const lang = jsonFile<Record<string, string>>(source, "assets/minecraft/lang/en_us.json");

	const names = new Map(
		Object.entries(lang).flatMap(([key, text]) => {
			const match = /^(?:item|block|entity)\.minecraft\.([a-z0-9_]+)$/.exec(key);

			return match?.[1] === undefined ? [] : [[match[1], text] as const];
		}),
	);

	const recipeDirectory = "data/minecraft/recipe";
	const recipes = filesOf(source, recipeDirectory).flatMap((path) => recipeOf(below(path, recipeDirectory), jsonFile<RawRecipe>(source, path)));
	const lootDirectory = "data/minecraft/loot_table";
	const lootTables = new Map(filesOf(source, lootDirectory).map((path) => [below(path, lootDirectory), jsonFile<LootTable>(source, path)] as const));
	const rawItems = parseJson<Record<string, RawItem>>(readFileSync(join(reportsDirectory, "items.json"), "utf8"));
	const items = new Map(Object.entries(rawItems).map(([id, raw]) => [bare(id), itemFactsOf(raw)] as const));
	const dataItems = parseJson<MinecraftDataItem[]>(readFileSync(join(blockDataDirectory, "items.json"), "utf8"));
	const itemNameById = new Map(dataItems.map((item) => [String(item.id), item.name] as const));
	const dataBlocks = parseJson<MinecraftDataBlock[]>(readFileSync(join(blockDataDirectory, "blocks.json"), "utf8"));

	const blocks = new Map(
		dataBlocks.flatMap((block) =>
			block.hardness === null
				? []
				: [
						[
							block.name,
							{
								hardness: block.hardness,
								resistance: block.resistance,
								harvestTools: block.harvestTools === undefined ? null : Object.keys(block.harvestTools).flatMap((id) => itemNameById.get(id) ?? []),
							},
						] as const,
					],
		),
	);

	const dimension = jsonFile<{ readonly min_y: number; readonly height: number; readonly monster_spawn_light_level: { readonly max_inclusive: number } }>(
		source,
		"data/minecraft/dimension_type/overworld.json",
	);

	const tagMembers = (kind: string, tag: string): string[] => {
		const text = source.read(`data/minecraft/tags/${kind}/${tag}.json`);

		if (text === null) return [];

		return parseJson<RawTag>(text).values.flatMap((entry) => (entry.startsWith("#") ? tagMembers(kind, bare(entry.slice(1))) : [bare(entry)]));
	};

	return {
		version,
		names,
		recipes,
		lootTables,
		items,
		blocks,
		oreVeins: loadOreVeins(source, dimension.min_y, dimension.height),
		biomes: filesOf(source, "data/minecraft/worldgen/biome")
			.map(nameOf)
			.filter((name) => name !== "the_void"),
		spawns: loadSpawns(source),
		monsterSpawnLightMax: dimension.monster_spawn_light_level.max_inclusive,
		worldMinY: dimension.min_y,
		worldHeight: dimension.height,
		tagMembers,
	};
};
