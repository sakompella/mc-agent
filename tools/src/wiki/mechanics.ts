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
		"Source: the game's data (tags, item components) and https://minecraft.wiki/w/Mining and https://minecraft.wiki/w/Tiers.",
		"",
		"## Tool tiers",
		"",
		"Tiers from worst to best: wooden, stone (and golden: mines fast, wears out fast, counts as wooden for what it can harvest), iron, diamond, netherite. A block's page says the lowest tier whose tool makes it drop its loot; a lower tier still breaks it, slowly, with no drop.",
		"",
		...table(["tier", "pickaxe speed (right tool)", "pickaxe durability", "sword attack damage", "axe attack damage"], rows),
		"",
		`- blocks that need at least a stone tool: ${tierBlocks("stone")}`,
		`- blocks that need at least an iron tool: ${tierBlocks("iron")}`,
		`- blocks that need a diamond tool: ${tierBlocks("diamond")}`,
		"",
		"## Time to break a block",
		"",
		"- per tick the block takes damage = tool speed / hardness / 30 when the tool is right for the block's drops, or / 100 when it is not; the block breaks when the sum reaches 1",
		"- tool speed is 1 for the bare hand or a tool that does not suit the block",
		"- the time per block is on each block's page, for each tier",
		"- tool kinds: pickaxe for stone, ores and metal blocks; axe for wood; shovel for dirt, sand, gravel and snow; hoe for leaves, hay and sculk; sword for cobweb and bamboo; shears for leaves, wool and cobweb",
		"- digging while falling (not on the ground) takes 5 times as long; digging in water without a helmet of Aqua Affinity takes 5 times as long",
		"- a tool loses 1 durability per block broken (a sword 2); a sword loses 1 per attack, a pickaxe 2",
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
		"Source: the game's worldgen data (placed_feature and configured_feature of each ore). https://minecraft.wiki/w/Ore",
		"",
		`The Overworld spans y ${data.worldMinY} to ${top}. Deepslate begins below y 0 and its ores are the deepslate versions. A vein is a clump of up to the listed size; veins per chunk (16x16 columns) is the frequency. A trapezoid is rarest at the ends of its range and commonest in the middle; ranges above are cut at the world's top.`,
		"",
		...table(["feature", "ore blocks", "vein size", "veins per chunk", "y range", "spread", "biomes"], rows),
		"",
		"- a range that reaches below the world's bottom is cut there, so the commonest layer of such an ore is the bottom of the world",
		"- a vein inside rock shows only where it touches air or water; ore in cave walls and on the sides of ravines is the ore you see first",
		"- the Nether has its own ores (nether_gold_ore, nether_quartz_ore, ancient_debris), not listed here",
		"",
	].join("\n");
};

const timeAndLight = (data: GameData): string =>
	[
		"# Time and light",
		"",
		"Source: the game's overworld timeline and dimension data, https://minecraft.wiki/w/Daylight_cycle and https://minecraft.wiki/w/Light.",
		"",
		"- the game runs at 20 ticks per second; one day is 24000 ticks (20 minutes)",
		"- tick 0 is sunrise, 6000 noon, 12000 sunset, 18000 midnight, 24000 the next sunrise",
		"- the sky is dark from about tick 13670 to 22330 (sky light falls to about a quarter of daylight)",
		"- zombies, skeletons and other undead catch fire in the sun between about tick 23460 and 12542 unless under cover, in water or helmeted",
		"- a bed can be slept in when it is dark, from about tick 12542 to 23460 (also in a thunderstorm), and sleeping to morning sets the player's respawn point",
		`- hostile mobs spawn in the Overworld only where block light is 0 and sky light is at most ${data.monsterSpawnLightMax}: any torch or lit block nearby stops spawns on the blocks it lights, and a cave stays dark all day`,
		"- light levels run 0 to 15; a torch gives 14 and light falls by 1 per block of distance",
		"- crops and saplings need light 9 or more to grow",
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
		"Source: the game's item data, https://minecraft.wiki/w/Hunger and https://minecraft.wiki/w/Food.",
		"",
		"- the hunger bar has 20 points (10 drumsticks); a hidden saturation value is used up before the bar drops",
		"- with hunger at 18 or more the player heals 1 health every 4 seconds (faster while saturation is high); below 18 there is no healing; at 0 hunger the player starves, losing 1 health every 4 seconds (down to 10 health on Easy, to 1 on Normal, to death on Hard)",
		"- the player cannot sprint when hunger is 6 or less",
		"- sprinting, jumping, attacking, taking damage and healing use up saturation and then hunger",
		"- eating takes 1.6 seconds and needs the food in the hand; food can be eaten when the bar is not full",
		"",
		...table(
			["food", "hunger points", "saturation"],
			foods.map((food) => [food.id, String(food.nutrition), number(food.saturation)]),
		),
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
		"Source: the game's recipes (cooking times) and https://minecraft.wiki/w/Fuel and https://minecraft.wiki/w/Smelting.",
		"",
		`- furnace: smelts ores, raw metals, sand, clay, logs (to charcoal), cobblestone, and raw food, ${cookingTime("smelting")} per item; blast_furnace: ores, raw metals and metal tools only, ${cookingTime("blasting")}; smoker: raw food only, ${cookingTime("smoking")}; campfire: raw food laid on it, ${cookingTime("campfire_cooking")} per item, no fuel item needed`,
		"- a furnace, blast_furnace or smoker burns one fuel item at a time; one fuel item smelts as many items as its burn time allows",
		`- planks, logs and other wood burn ${WOOD_BURN_TICKS / 20} s each (${WOOD_BURN_TICKS / SMELT_TICKS} items)`,
		"",
		...table(["fuel", "burns", "items smelted"], fuels),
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
		"Source: the game's item data (armor and attack attributes), https://minecraft.wiki/w/Armor, https://minecraft.wiki/w/Damage and https://minecraft.wiki/w/Fall_damage.",
		"",
		"Health is 20 points (10 hearts). Each armor point blocks about 4% of most damage (up to 80%); fire, drowning, starvation and magic ignore armor.",
		"",
		...table(["armor tier", "helmet", "chestplate", "leggings", "boots", "all four", "chestplate durability"], armorRows),
		"",
		...table(["weapon", "attack damage at full swing charge"], swordRows),
		"",
		"- attack damage scales with how charged the swing is; attacking again at once does a fraction",
		"- a hit made while falling (not on the ground, not in water) is a critical hit with 1.5 times the damage",
		"- falling damage is 1 health per block fallen beyond 3; a fall into water or onto a slime block does none, a hay bale cuts it by 80%, and a ladder, vine or cobweb you land in ends the fall",
		"- the player holds 15 seconds of air under water (300 ticks), then takes 2 damage per second",
		"- fire does 1 damage per second until put out by water; lava sets the player on fire and does heavy damage fast",
		"- a shield held up blocks the front damage of melee hits and arrows",
		"",
	].join("\n");
};

/** The mechanics pages, by path. Facts not in the game's data files are written out, each page with its source. */
export const mechanicsPages = (data: GameData, items: ReadonlyArray<string>): Map<string, string> =>
	new Map([
		["mechanics/tools-and-mining.md", toolsAndMining(data)],
		["mechanics/ore-generation.md", oreGeneration(data)],
		["mechanics/time-and-light.md", timeAndLight(data)],
		["mechanics/hunger-and-food.md", hungerAndFood(data, items)],
		["mechanics/fuel-and-smelting.md", fuelAndSmelting(data)],
		["mechanics/damage-and-armor.md", damageAndArmor(data)],
	]);
