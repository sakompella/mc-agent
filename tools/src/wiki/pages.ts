import { FUEL_TICKS, MOBS, SMELT_TICKS, WOOD_BURN_TICKS, type Scope } from "./scope.ts";
import type { GameData, ItemFacts, ToolRule } from "./game-data.ts";
import { dropDetail, dropLine, tableDrops, type Drop } from "./loot.ts";
import { cookingLines, craftingLines, otherLines, recipesFor, usedInIndex, verbOfPlace } from "./recipes.ts";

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

const more = (shown: number, total: number, what: string): string[] => (total > shown ? [`and ${total - shown} more ${what}`] : []);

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
	if (tier === null) return "no tool";

	if (tier === "any") return `${tool ?? "tool"}, any tier`;

	return `${tool ?? "tool"}, tier ${tier} or better`;
};

/** The block's `needs`, `hardness` and `time` lines. */
const miningLines = (context: PageContext, block: string): string[] => {
	const facts = context.data.blocks.get(block);

	if (facts === undefined) return [];

	if (facts.hardness < 0) return ["needs: unbreakable in survival"];

	const tool = toolKind(context, block);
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

					return [`${tierName}_${tool} ${mineSeconds(facts.hardness, speed, drops)}${drops ? "" : " (drops nothing)"}`];
				});

	return [
		`needs: ${needsText(neededTier(context, block), tool)}`,
		`hardness: ${number(facts.hardness)}`,
		`time: bare hand ${hand}${harvest === null ? "" : " (drops nothing)"}${tools.length === 0 ? "" : `; ${tools.join("; ")}`}`,
	];
};

const veinLines = (context: PageContext, block: string): string[] =>
	context.data.oreVeins
		.filter((vein) => vein.blocks.includes(block))
		.map((vein) => {
			const top = context.data.worldMinY + context.data.worldHeight - 1;
			const densest = vein.spread === "trapezoid" ? `, densest near ${Math.round((vein.lowestY + vein.highestY) / 2)}` : "";
			const air = vein.discardOnAirExposure > 0 ? `, ${vein.discardOnAirExposure * 100}% of blocks touching air skipped` : "";
			const biomes = vein.onlyInBiomes === null ? "" : `; biomes: ${vein.onlyInBiomes.join(", ")}`;

			return `${vein.feature}: veins up to ${vein.size} blocks, ${vein.frequency}, y ${vein.lowestY} to ${Math.min(vein.highestY, top)}${densest}${air}${biomes}`;
		});

const GROUPED_FROM = 5;

/** The `drops:` lines for a list of drops: one line each, except that five or more drops alike in all but the item (the sheep's wool colours) share one line. */
const dropsLines = (drops: ReadonlyArray<Drop>): string[] => {
	if (drops.length === 0) return ["drops: nothing"];

	const groups = Map.groupBy(drops, dropDetail);

	return [...groups].flatMap(([detail, group]) =>
		group.length >= GROUPED_FROM ? [`drops: one of ${group.map((drop) => drop.item).join(" | ")}: ${detail}`] : group.map((drop) => `drops: ${dropLine(drop)}`),
	);
};

/** The `fuel:` line of an item: how long it burns and how many items it smelts. */
const fuelLines = (context: PageContext, id: string): string[] => {
	const burnsAsWood = context.data.tagMembers("item", "logs_that_burn").includes(id) || context.data.tagMembers("item", "planks").includes(id);
	const ticks = burnsAsWood ? WOOD_BURN_TICKS : FUEL_TICKS.get(id);

	return ticks === undefined ? [] : [`fuel: ${number(ticks / 20)} s, smelts ${number(ticks / SMELT_TICKS)} items`];
};

const TAG_SHOWN = 8;

const blocksText = (context: PageContext, blocks: ReadonlyArray<string>): string =>
	blocks
		.map((entry) => {
			if (entry.startsWith("#mineable/")) return `blocks for the ${entry.slice("#mineable/".length)}`;

			if (!entry.startsWith("#")) return entry;

			const members = context.data.tagMembers("block", entry.slice(1));

			return members.length <= TAG_SHOWN ? members.join(", ") : `${members.slice(0, TAG_SHOWN).join(", ")}, ... (${members.length} in all)`;
		})
		.join(", ");

const TIER_OF_INCORRECT = /^#incorrect_for_(\w+)_tool$/;

const statLines = (context: PageContext, id: string, facts: ItemFacts): string[] => {
	const lines = [`stack: ${facts.maxStack}`];

	if (facts.maxDamage !== null) lines.push(`durability: ${facts.maxDamage}`);

	if (facts.attackDamage !== null)
		lines.push(`damage: ${number(facts.attackDamage + 1)} (${number((facts.attackDamage + 1) / 2)} hearts) at full charge; cooldown ${number(1 / (4 + (facts.attackSpeed ?? 0)))} s`);

	if (facts.armor !== null && facts.equipSlot !== null) lines.push(`armor: ${facts.armor} (${facts.equipSlot})${facts.armorToughness ? `, toughness ${facts.armorToughness}` : ""}`);

	if (facts.food !== null) lines.push(`food: ${facts.food.nutrition} hunger (${number(facts.food.nutrition / 2)} drumsticks), saturation ${number(facts.food.saturation)}`);

	for (const rule of facts.toolRules) if (rule.speed !== undefined && rule.speed <= 1000) lines.push(`mines: ${blocksText(context, rule.blocks)} at speed ${number(rule.speed)}`);

	const tier = facts.toolRules.flatMap((rule) => (rule.correct_for_drops === false ? rule.blocks.flatMap((entry) => TIER_OF_INCORRECT.exec(entry)?.[1] ?? []) : []))[0];

	if (tier !== undefined) lines.push(`tier: ${tier}`);

	return [...lines, ...fuelLines(context, id)];
};

const sourceLines = (found: ReadonlyArray<{ source: string; drop: Drop }>, label: string): string[] => {
	const ordered = found.toSorted((first, second) => Number(first.drop.when.some((text) => text.includes("Silk"))) - Number(second.drop.when.some((text) => text.includes("Silk"))));

	return [
		...ordered
			.slice(0, MORE_LIMIT)
			.map(
				({ source, drop }) =>
					`drops from ${label} ${source}: ${drop.amount}${drop.when.length === 0 ? "" : `, ${drop.when.join(", ")}`}${drop.notes.length === 0 ? "" : ` (${drop.notes.join("; ")})`}`,
			),
		...more(MORE_LIMIT, ordered.length, `${label}s`),
	];
};

const usedInLines = (context: PageContext, id: string): string[] => {
	const results = [...(context.usedIn.get(id) ?? [])].filter(([result]) => result !== id);

	const rank = (result: string): number => {
		const at = context.scope.items.indexOf(result);

		return at < 0 ? context.scope.items.length : at;
	};

	const ordered = results.toSorted(([first], [second]) => rank(first) - rank(second) || first.localeCompare(second));

	const verbs = Map.groupBy(
		ordered.slice(0, USED_IN_LIMIT).flatMap(([result, places]) => [...places].map((place) => ({ result, verb: verbOfPlace(place) }))),
		({ verb }) => verb,
	);

	return [...[...verbs].map(([verb, entries]) => `${verb}: ${entries.map(({ result }) => result).join(", ")}`), ...more(USED_IN_LIMIT, ordered.length, "items")];
};

/** The page of one item: how to get it first, then its stats, then what it goes into. */
export const itemPage = (context: PageContext, id: string): string => {
	const { data } = context;
	const facts = data.items.get(id);

	if (facts === undefined) throw new Error(`no item ${id} in the data`);

	const recipes = recipesFor(data, id);
	const crafting = recipes.crafting.slice(0, RECIPE_LIMIT).flatMap((recipe) => craftingLines(recipe, context));
	const cooking = cookingLines(recipes.cooking, context);
	const other = otherLines(recipes.other.slice(0, RECIPE_LIMIT), context);
	const mined = sourceLines(context.blockDrops.get(id) ?? [], "block");
	const mobs = sourceLines(context.mobDrops.get(id) ?? [], "mob");
	const fished = sourceLines(context.fishing.get(id) ?? [], "fishing table");
	const obtain = [...crafting, ...cooking, ...other, ...mined, ...mobs, ...fished];
	const block = context.scope.blocks.includes(id) ? [`block: blocks/${id}.md`] : [];
	const used = usedInLines(context, id);

	return [
		`# ${id}`,
		"",
		"## How to get it",
		"",
		...(obtain.length === 0 ? ["found in the world (chests, structures)"] : obtain),
		"",
		"## Stats",
		"",
		...statLines(context, id, facts),
		...block,
		...(used.length === 0 ? [] : ["", "## Used in", "", ...used]),
		"",
	].join("\n");
};

/** The page of one block: what mining it needs and takes, and what it drops, together. */
export const blockPage = (context: PageContext, id: string): string => {
	const { data } = context;
	const table = data.lootTables.get(`blocks/${id}`);
	const drops = table === undefined ? [] : tableDrops(table, data.lootTables);
	const veins = veinLines(context, id);

	return [
		`# ${id}`,
		"",
		"## Mine",
		"",
		...miningLines(context, id),
		...dropsLines(drops),
		...(context.scope.items.includes(id) ? [`item: items/${id}.md`] : []),
		...(veins.length === 0 ? [] : ["", "## Generates", "", ...veins]),
		"",
	].join("\n");
};

const SPAWN_RULES: ReadonlyMap<string, string> = new Map([
	["monster", "appears in the dark (block light 0, sky light at most {light}), at least 24 blocks from the player: on the surface mostly at night, underground any time"],
	["creature", "appears with a new chunk's world generation, on grass blocks in daylight, and stays; breeding makes more"],
	["water_creature", "appears in water"],
	["underground_water_creature", "appears in water underground"],
	["water_ambient", "appears in water, as a school"],
	["ambient", "appears in the dark"],
	["axolotls", "appears in the water of lush caves"],
	["misc", "appears by special means only"],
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
			`${entry.category}, groups of ${entry.groupSize}: ${where.join("; ")}`,
			`  ${(SPAWN_RULES.get(entry.category) ?? "see the game's rules").replace("{light}", String(context.data.monsterSpawnLightMax))}`,
		];
	});
};

/** The page of one mob: how to fight it, what it drops, where it spawns. */
export const mobPage = (context: PageContext, id: string): string => {
	const { data } = context;
	const facts = MOBS.get(id);
	const table = data.lootTables.get(`entities/${id}`);
	const drops = table === undefined ? [] : tableDrops(table, data.lootTables);
	const spawns = spawnLines(context, id);

	return [
		`# ${id}`,
		"",
		"## Fight",
		"",
		...(facts === undefined
			? []
			: [
					`${facts.temperament}, health ${facts.health} (${facts.health / 2} hearts)${facts.meleeDamage === null ? "" : `, melee ${facts.meleeDamage} on Normal`}`,
					...(facts.notes === "" ? [] : [facts.notes]),
				]),
		"",
		"## Drops",
		"",
		...dropsLines(drops),
		"",
		"## Spawns",
		"",
		...(spawns.length === 0 ? ["not in the biomes' spawn lists"] : spawns),
		"",
	].join("\n");
};
