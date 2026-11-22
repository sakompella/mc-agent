import { FUEL_TICKS, MOBS, SMELT_TICKS, WOOD_BURN_TICKS, type Scope } from "./scope.ts";
import type { GameData, ItemFacts, ToolRule } from "./game-data.ts";
import { dropDetail, dropLine, tableDrops, type Drop } from "./loot.ts";
import { cookingLines, craftingLines, otherLines, recipesFor, usedInIndex } from "./recipes.ts";

const MORE_LIMIT = 10;

const USED_IN_LIMIT = 25;

const RECIPE_LIMIT = 6;

/** What every page of one run of the generator shares: the data, and the tags the pages named (listed afterwards in `tags.md`). */
export interface PageContext {
	readonly data: GameData;
	readonly scope: Scope;
	readonly usedTags: Set<string>;
	readonly usedIn: Map<string, Map<string, Set<string>>>;
	readonly blockDrops: Map<string, Array<{ source: string; drop: Drop }>>;
	readonly mobDrops: Map<string, Array<{ source: string; drop: Drop }>>;
	readonly fishing: Map<string, Array<{ source: string; drop: Drop }>>;
}

const sourcesFrom = (data: GameData, prefix: string): Map<string, Array<{ source: string; drop: Drop }>> => {
	const index = new Map<string, Array<{ source: string; drop: Drop }>>();

	for (const [path, table] of data.lootTables) {
		if (!path.startsWith(prefix)) continue;

		const source = path.slice(prefix.length);

		for (const drop of tableDrops(table, data.lootTables)) index.set(drop.item, [...(index.get(drop.item) ?? []), { source, drop }]);
	}

	return index;
};

export const pageContext = (data: GameData, scope: Scope): PageContext => ({
	data,
	scope,
	usedTags: new Set<string>(),
	usedIn: usedInIndex(data),
	blockDrops: sourcesFrom(data, "blocks/"),
	mobDrops: sourcesFrom(data, "entities/"),
	fishing: new Map([...sourcesFrom(data, "gameplay/fishing/")].map(([item, found]) => [item, found.filter(({ source }) => ["fish", "junk", "treasure"].includes(source))] as const)),
});

const display = (context: PageContext, id: string): string => context.data.names.get(id) ?? id;

const more = (shown: number, total: number): string[] => (total > shown ? [`- and ${total - shown} more`] : []);

const number = (value: number): string => String(Number(value.toFixed(2)));

const TIER_ORDER = ["wooden", "stone", "iron", "diamond", "netherite"];

const speedOn = (context: PageContext, facts: ItemFacts, block: string): number | null => {
	const rule = facts.toolRules.find((candidate) => candidate.speed !== undefined && ruleMatches(context, candidate, block));

	return rule?.speed ?? null;
};

const ruleMatches = (context: PageContext, rule: ToolRule, block: string): boolean =>
	rule.blocks.some((entry) => (entry.startsWith("#") ? context.data.tagMembers("block", entry.slice(1)).includes(block) : entry === block));

const toolKind = (context: PageContext, block: string): string | null =>
	["pickaxe", "axe", "shovel", "hoe"].find((tool) => context.data.tagMembers("block", `mineable/${tool}`).includes(block)) ?? null;

/** The lowest tool tier a block's drops need, from the `needs_*_tool` tags; "any" for a block that needs a tool of some tier. */
const neededTier = (context: PageContext, block: string): string | null => {
	const tier = ["diamond", "iron", "stone"].find((name) => context.data.tagMembers("block", `needs_${name}_tool`).includes(block));

	if (tier !== undefined) return tier;

	return context.data.blocks.get(block)?.harvestTools === null ? null : "any";
};

const mineSeconds = (hardness: number, speed: number, drops: boolean): string => {
	if (hardness === 0) return "instant";

	const damagePerTick = speed / hardness / (drops ? 30 : 100);

	return damagePerTick >= 1 ? "instant" : `${number(Math.ceil(1 / damagePerTick) / 20)} s`;
};

const needsText = (tier: string | null, tool: string | null): string => {
	if (tier === null) return "any tool, or the bare hand";

	if (tier === "any") return `a ${tool ?? "tool"} of any tier`;

	return `a ${tool ?? "tool"} of tier ${tier} or better`;
};

const miningLines = (context: PageContext, block: string): string[] => {
	const facts = context.data.blocks.get(block);

	if (facts === undefined) return [];

	if (facts.hardness < 0) return ["- cannot be broken in survival"];

	const tool = toolKind(context, block);
	const tier = neededTier(context, block);
	const needs = needsText(tier, tool);
	const harvest = facts.harvestTools;
	const hand = mineSeconds(facts.hardness, 1, harvest === null);

	const tools =
		tool === null
			? []
			: TIER_ORDER.concat("golden").flatMap((tierName) => {
					const item = context.data.items.get(`${tierName}_${tool}`);
					const speed = item === undefined ? null : speedOn(context, item, block);

					if (speed === null) return [];

					const drops = harvest === null || harvest.includes(`${tierName}_${tool}`);

					return [`${tierName}_${tool} ${mineSeconds(facts.hardness, speed, drops)}${drops ? "" : " (no drop)"}`];
				});

	return [
		`- the drops need: ${needs}`,
		`- time to break, no enchantments, standing on the ground, not in water: bare hand ${hand}${harvest === null ? "" : " (no drop)"}${tools.length === 0 ? "" : `; ${tools.join("; ")}`}`,
	];
};

const veinLines = (context: PageContext, block: string): string[] =>
	context.data.oreVeins
		.filter((vein) => vein.blocks.includes(block))
		.map(
			(vein) =>
				`- ${vein.feature}: veins of up to ${vein.size} blocks, ${vein.frequency} per chunk, y ${vein.lowestY} to ${Math.min(vein.highestY, context.data.worldMinY + context.data.worldHeight - 1)} (${vein.spread === "trapezoid" ? "most common near the middle of that range" : "evenly spread over that range"})${vein.discardOnAirExposure > 0 ? `, blocks touching air are skipped ${vein.discardOnAirExposure * 100}% of the time` : ""}${vein.onlyInBiomes === null ? "" : `; only in the biomes ${vein.onlyInBiomes.join(", ")}`}`,
		);

const GROUPED_FROM = 5;

/** The lines for a list of drops: one line each, except that five or more drops alike in all but the item (the sheep's wool colours) share one line. */
const dropsSection = (drops: ReadonlyArray<Drop>): string[] => {
	if (drops.length === 0) return ["- nothing"];

	const groups = Map.groupBy(drops, dropDetail);

	return [...groups].flatMap(([detail, group]) => (group.length >= GROUPED_FROM ? [`- one of ${group.map((drop) => drop.item).join(" | ")}: ${detail}`] : group.map((drop) => `- ${dropLine(drop)}`)));
};

/** The fuel facts of an item, as lines: how long it burns and how many items it smelts. */
const fuelLines = (context: PageContext, id: string): string[] => {
	const burnsAsWood = context.data.tagMembers("item", "logs_that_burn").includes(id) || context.data.tagMembers("item", "planks").includes(id);
	const ticks = burnsAsWood ? WOOD_BURN_TICKS : FUEL_TICKS.get(id);

	return ticks === undefined ? [] : [`- fuel: burns ${number(ticks / 20)} s, smelts ${number(ticks / SMELT_TICKS)} items in a furnace`];
};

const statLines = (context: PageContext, id: string, facts: ItemFacts): string[] => {
	const lines = [`- stacks to ${facts.maxStack}`];

	if (facts.maxDamage !== null) lines.push(`- durability: ${facts.maxDamage} uses`);

	if (facts.attackDamage !== null)
		lines.push(
			`- attack damage: ${number(facts.attackDamage + 1)} (${number((facts.attackDamage + 1) / 2)} hearts) at full swing charge; swing cooldown ${number(1 / (4 + (facts.attackSpeed ?? 0)))} s`,
		);

	if (facts.armor !== null && facts.equipSlot !== null) lines.push(`- armor: ${facts.armor} points (slot ${facts.equipSlot})${facts.armorToughness ? `, toughness ${facts.armorToughness}` : ""}`);

	if (facts.food !== null) lines.push(`- food: restores ${facts.food.nutrition} hunger points (${number(facts.food.nutrition / 2)} drumsticks), saturation ${number(facts.food.saturation)}`);

	for (const rule of facts.toolRules) {
		if (rule.speed === undefined || rule.speed > 1000) continue;

		lines.push(`- mining speed ${number(rule.speed)} on ${rule.blocks.join(", ")}${rule.correct_for_drops === true ? " (the right tool for their drops)" : ""}`);
	}

	const incorrect = facts.toolRules.find((rule) => rule.correct_for_drops === false);

	if (incorrect !== undefined) lines.push(`- blocks in ${incorrect.blocks.join(", ")} give no drops with it`);

	return [...lines, ...fuelLines(context, id)];
};

const sourceLines = (found: ReadonlyArray<{ source: string; drop: Drop }>, label: string): string[] => {
	const ordered = found.toSorted((first, second) => Number(first.drop.when.some((text) => text.includes("Silk"))) - Number(second.drop.when.some((text) => text.includes("Silk"))));

	return [
		...ordered
			.slice(0, MORE_LIMIT)
			.map(({ source, drop }) => `- ${label} ${source}: ${drop.amount}${drop.when.length === 0 ? "" : `, ${drop.when.join(", ")}`}${drop.notes.length === 0 ? "" : ` (${drop.notes.join("; ")})`}`),
		...more(MORE_LIMIT, ordered.length),
	];
};

const usedInLines = (context: PageContext, id: string): string[] => {
	const results = [...(context.usedIn.get(id) ?? [])].filter(([result]) => result !== id);

	const rank = (result: string): number => {
		const at = context.scope.items.indexOf(result);

		return at < 0 ? context.scope.items.length : at;
	};

	const ordered = results.toSorted(([first], [second]) => rank(first) - rank(second) || first.localeCompare(second));

	return [...ordered.slice(0, USED_IN_LIMIT).map(([result, places]) => `- ${result} (${[...places].join(", ")})`), ...more(USED_IN_LIMIT, ordered.length)];
};

/** The page of one item. */
export const itemPage = (context: PageContext, id: string): string => {
	const { data } = context;
	const facts = data.items.get(id);

	if (facts === undefined) throw new Error(`no item ${id} in the data`);

	const recipes = recipesFor(data, id);
	const crafting = recipes.crafting.slice(0, RECIPE_LIMIT).flatMap((recipe) => craftingLines(recipe, context.usedTags));
	const cooking = cookingLines(recipes.cooking, context.usedTags);
	const other = otherLines(recipes.other.slice(0, RECIPE_LIMIT), context.usedTags);
	const mined = sourceLines(context.blockDrops.get(id) ?? [], "from mining block");
	const mobs = sourceLines(context.mobDrops.get(id) ?? [], "dropped by mob");
	const fished = sourceLines(context.fishing.get(id) ?? [], "from fishing, table");
	const obtain = [...crafting, ...cooking, ...other, ...mined, ...mobs, ...fished];
	const block = context.scope.blocks.includes(id) ? [`placed as block ${id}: blocks/${id}.md`] : [];
	const used = usedInLines(context, id);

	return [
		`# ${id} (${display(context, id)})`,
		"",
		"kind: item",
		"",
		"## Facts",
		"",
		...statLines(context, id, facts),
		...block.map((line) => `- ${line}`),
		"",
		"## How to get it",
		"",
		...(obtain.length === 0 ? ["- not craftable, not a block drop and not a mob drop in the data (it is found in the world, such as in chests)"] : obtain),
		"",
		"## Used in",
		"",
		...(used.length === 0 ? ["- no recipe"] : used),
		"",
	].join("\n");
};

/** The page of one block. */
export const blockPage = (context: PageContext, id: string): string => {
	const { data } = context;
	const table = data.lootTables.get(`blocks/${id}`);
	const drops = table === undefined ? [] : tableDrops(table, data.lootTables);
	const veins = veinLines(context, id);
	const facts = data.blocks.get(id);

	return [
		`# ${id} (${display(context, id)})`,
		"",
		"kind: block",
		"",
		"## Facts",
		"",
		...(facts === undefined ? [] : [`- hardness ${number(facts.hardness)}, blast resistance ${number(facts.resistance)}`]),
		...(context.scope.items.includes(id) ? [`- as an item: items/${id}.md`] : []),
		"",
		"## Mining",
		"",
		...miningLines(context, id),
		"",
		"## Drops when broken",
		"",
		...dropsSection(drops),
		...(veins.length === 0 ? [] : ["", "## Where it generates", "", ...veins, "- overview: mechanics/ore-generation.md"]),
		"",
	].join("\n");
};

const SPAWN_RULES: ReadonlyMap<string, string> = new Map([
	[
		"monster",
		"spawn rule: appears in the dark, at block light 0 and sky light at most {light}, at least 24 blocks from the player (so on the surface mostly at night, and underground any time); despawns when the player is far",
	],
	["creature", "spawn rule: appears with a new chunk's world generation, on grass blocks in daylight, and mostly stays; use a breeding item to get more"],
	["water_creature", "spawn rule: appears in water"],
	["underground_water_creature", "spawn rule: appears in water underground"],
	["water_ambient", "spawn rule: appears in water, as a school"],
	["ambient", "spawn rule: appears in the dark"],
	["axolotls", "spawn rule: appears in the water of lush caves"],
	["misc", "spawn rule: only by special means"],
]);

const NETHER = new Set(["nether_wastes", "soul_sand_valley", "crimson_forest", "warped_forest", "basalt_deltas"]);

const END = new Set(["the_end", "small_end_islands", "end_midlands", "end_highlands", "end_barrens"]);

const MANY = 30;

const MISSING_LISTED = 20;

const spawnLines = (context: PageContext, id: string): string[] => {
	const entries = context.data.spawns.get(id) ?? [];

	return entries.flatMap((entry) => {
		const overworld = entry.biomes.filter((biome) => !NETHER.has(biome) && !END.has(biome));
		const nether = entry.biomes.filter((biome) => NETHER.has(biome));
		const end = entry.biomes.filter((biome) => END.has(biome));
		const overworldBiomes = context.data.biomes.filter((biome) => !NETHER.has(biome) && !END.has(biome));
		const missing = overworldBiomes.filter((biome) => !overworld.includes(biome));

		const everywhere =
			missing.length <= MISSING_LISTED ? `${overworld.length} of ${overworldBiomes.length} biomes, all except ${missing.join(", ")}` : `${overworld.length} of ${overworldBiomes.length} biomes`;

		const where = [
			overworld.length === 0 ? [] : [`Overworld ${overworld.length <= MANY ? overworld.join(", ") : everywhere}`],
			nether.length === 0 ? [] : [`Nether ${nether.join(", ")}`],
			end.length === 0 ? [] : [`End ${end.join(", ")}`],
		].flat();

		return [
			`- ${entry.category}, in groups of ${entry.groupSize}: ${where.join("; ")}`,
			`  ${(SPAWN_RULES.get(entry.category) ?? "spawn rule: see the wiki").replace("{light}", String(context.data.monsterSpawnLightMax))}`,
		];
	});
};

/** The page of one mob. */
export const mobPage = (context: PageContext, id: string): string => {
	const { data } = context;
	const facts = MOBS.get(id);
	const table = data.lootTables.get(`entities/${id}`);
	const drops = table === undefined ? [] : tableDrops(table, data.lootTables);
	const spawns = spawnLines(context, id);

	return [
		`# ${id} (${display(context, id)})`,
		"",
		"kind: mob",
		"",
		"## Facts",
		"",
		...(facts === undefined
			? []
			: [
					`- ${facts.temperament}; health ${facts.health} (${facts.health / 2} hearts)${facts.meleeDamage === null ? "" : `; melee damage ${facts.meleeDamage} on Normal difficulty`}`,
					...(facts.notes === "" ? [] : [`- ${facts.notes}`]),
				]),
		"",
		"## Drops when killed",
		"",
		...dropsSection(drops),
		"",
		"## Where it spawns",
		"",
		...(spawns.length === 0 ? ["- not from the biomes' spawn lists"] : spawns),
		"",
	].join("\n");
};
