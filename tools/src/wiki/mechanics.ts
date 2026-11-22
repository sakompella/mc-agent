import { FUEL_TICKS, SMELT_TICKS, WOOD_BURN_TICKS } from "./scope.ts";
import type { GameData } from "./game-data.ts";

const OVERWORLD_ORES = /^(?:deepslate_)?(?:coal|iron|copper|gold|redstone|lapis|diamond|emerald)_ore$/;

const COPPER_BUILDING = /^(?:waxed_|exposed_|weathered_|oxidized_)|cut_|chiseled_|_grate$|_bulb$|_trapdoor$|_chest$|lightning_rod$/;

const TIERS = ["wooden", "stone", "golden", "iron", "diamond", "netherite"];

const number = (value: number): string => String(Number(value.toFixed(2)));

const table = (header: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string>>): string[] => [
	`| ${header.join(" | ")} |`,
	`|${header.map(() => "---").join("|")}|`,
	...rows.map((row) => `| ${row.join(" | ")} |`),
];

const toolSpeed = (data: GameData, tool: string, tier: string): string => {
	const rule = data.items.get(`${tier}_${tool}`)?.toolRules.find((candidate) => candidate.speed !== undefined && candidate.speed < 1000 && candidate.correct_for_drops === true);

	return rule?.speed === undefined ? "-" : number(rule.speed);
};

const toolsAndMining = (data: GameData): string => {
	const rows = TIERS.map((tier) => [
		tier,
		toolSpeed(data, "pickaxe", tier),
		String(data.items.get(`${tier}_pickaxe`)?.maxDamage ?? "-"),
		number((data.items.get(`${tier}_sword`)?.attackDamage ?? 0) + 1),
		String(data.items.get(`${tier}_axe`) === undefined ? "-" : number((data.items.get(`${tier}_axe`)?.attackDamage ?? 0) + 1)),
	]);

	const tierBlocks = (tier: string): string => {
		const members = data.tagMembers("block", `needs_${tier}_tool`);
		const copperBuilding = members.filter((block) => COPPER_BUILDING.test(block));

		return [
			...members.filter((block) => !COPPER_BUILDING.test(block)),
			...(copperBuilding.length === 0 ? [] : [`the ${copperBuilding.length} cut, chiseled, waxed and oxidized copper building blocks`]),
		].join(", ");
	};

	return [
		"# Tools and mining",
		"",
		"## Tool tiers",
		"",
		"tiers, worst to best: wooden, stone, iron, diamond, netherite; golden mines fast, wears out fast and harvests like wooden",
		"a lower tier than a block needs breaks it slowly and drops nothing",
		"",
		...table(["tier", "pickaxe speed (right tool)", "pickaxe durability", "sword attack damage", "axe attack damage"], rows),
		"",
		`needs stone tier or better: ${tierBlocks("stone")}`,
		`needs iron tier or better: ${tierBlocks("iron")}`,
		`needs diamond tier: ${tierBlocks("diamond")}`,
		"",
		"## Time to break",
		"",
		"damage per tick: tool speed / hardness / 30 with the tool right for the drops, / 100 otherwise; the block breaks when the sum reaches 1",
		"tool speed: 1 for the bare hand or a tool that does not suit the block",
		"tool kinds: pickaxe for stone, ores and metal blocks; axe for wood; shovel for dirt, sand, gravel and snow; hoe for leaves, hay and sculk; sword for cobweb and bamboo; shears for leaves, wool and cobweb",
		"slower by 5 times: digging while falling, digging in water without Aqua Affinity",
		"durability per block: 1 (sword 2); per attack: sword 1, pickaxe 2",
		"",
		"source: https://minecraft.wiki/w/Mining, https://minecraft.wiki/w/Tiers",
		"",
	].join("\n");
};

const oreGeneration = (data: GameData): string => {
	const top = data.worldMinY + data.worldHeight - 1;

	const rows = data.oreVeins
		.filter((vein) => vein.blocks.some((block) => OVERWORLD_ORES.test(block)))
		.toSorted((first, second) => first.blocks[0]!.localeCompare(second.blocks[0]!) || first.feature.localeCompare(second.feature))
		.map((vein) => [
			vein.feature,
			vein.blocks.join(", "),
			String(vein.size),
			vein.frequency,
			`${vein.lowestY} to ${Math.min(vein.highestY, top)}`,
			vein.spread === "trapezoid" ? `middle ${Math.round((vein.lowestY + vein.highestY) / 2)}` : "even",
			vein.onlyInBiomes === null ? "all" : vein.onlyInBiomes.join(", "),
		]);

	return [
		"# Ore generation",
		"",
		`world: y ${data.worldMinY} to ${top}; deepslate below y 0 (deepslate ores there)`,
		"vein: a clump of up to the listed size; chunk: 16x16 columns",
		"spread: even over the range, or densest in the middle (a trapezoid); ranges are cut at the world's top and bottom, so a range reaching below the bottom is densest at the bottom",
		"",
		...table(["feature", "ore blocks", "vein size", "veins", "y range", "spread", "biomes"], rows),
		"",
		"visible: a vein shows where it touches air or water, such as cave walls and ravine sides",
		"Nether ores (nether_gold_ore, nether_quartz_ore, ancient_debris) have their own features",
		"",
		"source: the game's worldgen data; https://minecraft.wiki/w/Ore",
		"",
	].join("\n");
};

const timeAndLight = (data: GameData): string =>
	[
		"# Time and light",
		"",
		"day: 24000 ticks, 20 per second (20 minutes); tick 0 sunrise, 6000 noon, 12000 sunset, 18000 midnight",
		"dark: about tick 13670 to 22330, when sky light falls to a quarter of daylight",
		"burn: undead catch fire in the sun between about tick 23460 and 12542 unless under cover, in water or helmeted",
		"bed: sleeps when dark, about tick 12542 to 23460 (also in thunder); sleeping sets the respawn point",
		`spawn: hostile mobs appear where block light is 0 and sky light is at most ${data.monsterSpawnLightMax}; a torch or other light stops spawns on the blocks it lights, and a cave stays dark all day`,
		"light: levels 0 to 15; a torch gives 14; light falls 1 per block of distance",
		"grow: crops and saplings need light 9 or more",
		"",
		"source: the game's overworld timeline and dimension data; https://minecraft.wiki/w/Daylight_cycle, https://minecraft.wiki/w/Light",
		"",
	].join("\n");

const hungerAndFood = (data: GameData, items: ReadonlyArray<string>): string => {
	const foods = items
		.flatMap((id) => {
			const food = data.items.get(id)?.food;

			return food === undefined || food === null ? [] : [{ id, ...food }];
		})
		.toSorted((first, second) => second.nutrition - first.nutrition || second.saturation - first.saturation);

	return [
		"# Hunger and food",
		"",
		"bar: 20 hunger points (10 drumsticks); saturation, a hidden buffer, drops before the bar does",
		"heal: 1 health every 4 seconds at hunger 18 or more (faster while saturation is high)",
		"starve: at hunger 0, 1 health every 4 seconds, down to 10 health on Easy, 1 on Normal, death on Hard",
		"sprint: needs hunger above 6",
		"drain: sprinting, jumping, attacking, taking damage and healing use saturation, then hunger",
		"eat: 1.6 seconds with the food in hand; works when the bar is not full",
		"",
		...table(
			["food", "hunger points", "saturation"],
			foods.map((food) => [food.id, String(food.nutrition), number(food.saturation)]),
		),
		"",
		"source: the game's item data; https://minecraft.wiki/w/Hunger, https://minecraft.wiki/w/Food",
		"",
	].join("\n");
};

const fuelAndSmelting = (data: GameData): string => {
	const cookingTime = (kind: string): string => {
		const ticks = data.recipes.find((recipe) => recipe.kind === kind)?.cookingTicks;

		return ticks === undefined || ticks === null ? "-" : `${ticks / 20} s`;
	};

	const fuels = [...FUEL_TICKS].toSorted(([, first], [, second]) => second - first).map(([id, ticks]) => [id, `${number(ticks / 20)} s`, number(ticks / SMELT_TICKS)]);

	return [
		"# Fuel and smelting",
		"",
		`smelt (furnace): ores, raw metals, sand, clay, logs (to charcoal), cobblestone, raw food; ${cookingTime("smelting")} each`,
		`blast (blast_furnace): ores, raw metals, metal tools; ${cookingTime("blasting")} each`,
		`smoke (smoker): raw food; ${cookingTime("smoking")} each`,
		`cook (campfire): raw food laid on it; ${cookingTime("campfire_cooking")} each; burns no fuel item`,
		"fuel: furnace, blast_furnace and smoker burn one fuel item at a time; its burn time sets how many items it smelts",
		`wood: planks, logs and other wood burn ${WOOD_BURN_TICKS / 20} s each (${WOOD_BURN_TICKS / SMELT_TICKS} items)`,
		"",
		...table(["fuel", "burns", "items smelted"], fuels),
		"",
		"source: the game's recipes (cooking times); https://minecraft.wiki/w/Fuel, https://minecraft.wiki/w/Smelting",
		"",
	].join("\n");
};

const damageAndArmor = (data: GameData): string => {
	const armorRows = ["leather", "chainmail", "iron", "golden", "diamond", "netherite"].map((tier) => {
		const piece = (kind: string): number => data.items.get(`${tier}_${kind}`)?.armor ?? 0;
		const points = ["helmet", "chestplate", "leggings", "boots"].map(piece);

		return [tier, ...points.map(String), String(points.reduce((sum, value) => sum + value, 0)), String(data.items.get(`${tier}_chestplate`)?.maxDamage ?? "-")];
	});

	const swordRows = TIERS.map((tier) => [`${tier}_sword`, number((data.items.get(`${tier}_sword`)?.attackDamage ?? 0) + 1)]);

	return [
		"# Damage and armor",
		"",
		"health: 20 points (10 hearts)",
		"armor: each point blocks about 4% of most damage, up to 80%; fire, drowning, starvation and magic bypass it",
		"",
		...table(["armor tier", "helmet", "chestplate", "leggings", "boots", "all four", "chestplate durability"], armorRows),
		"",
		...table(["weapon", "attack damage at full swing charge"], swordRows),
		"",
		"swing: damage scales with the charge since the last swing",
		"critical: a hit while falling (off the ground, out of water) does 1.5 times the damage",
		"fall: 1 health per block beyond 3; water and slime blocks stop it, a hay bale cuts it by 80%, a ladder, vine or cobweb you land in ends it",
		"drown: 15 seconds of air under water (300 ticks), then 2 damage per second",
		"fire: 1 damage per second until water puts it out; lava sets the player on fire and does heavy damage fast",
		"shield: held up, blocks the front damage of melee hits and arrows",
		"",
		"source: the game's item data; https://minecraft.wiki/w/Armor, https://minecraft.wiki/w/Damage, https://minecraft.wiki/w/Fall_damage",
		"",
	].join("\n");
};

/** The mechanics pages, by path. Facts not in the game's data files are written out, each page ending with its source. */
export const mechanicsPages = (data: GameData, items: ReadonlyArray<string>): Map<string, string> =>
	new Map([
		["mechanics/tools-and-mining.md", toolsAndMining(data)],
		["mechanics/ore-generation.md", oreGeneration(data)],
		["mechanics/time-and-light.md", timeAndLight(data)],
		["mechanics/hunger-and-food.md", hungerAndFood(data, items)],
		["mechanics/fuel-and-smelting.md", fuelAndSmelting(data)],
		["mechanics/damage-and-armor.md", damageAndArmor(data)],
	]);
