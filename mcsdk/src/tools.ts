/** The tool a block is mined with: its kind, the lowest harvest tier that drops it, and whether the block drops nothing without such a tool. */
export type ToolPlan = { kind: "pickaxe" | "axe" | "shovel" | "hoe"; minTier: number; required: boolean };

/** The materials a tool is made of, best first, as the game's ids name them: `iron_pickaxe`. Gold digs fastest after diamond, but harvests like wood. */
const MATERIALS = ["netherite", "diamond", "iron", "copper", "stone", "golden", "wooden"] as const;

/** What each material harvests: 0 wood and gold, 1 stone and copper, 2 iron, 3 diamond and netherite. */
const TIERS: Record<(typeof MATERIALS)[number], number> = { netherite: 3, diamond: 3, iron: 2, copper: 1, stone: 1, golden: 0, wooden: 0 };

const AXE = /(_log|_wood|_stem|_hyphae|_planks)$|^(crafting_table|chest|trapped_chest|barrel|bookshelf|ladder|pumpkin|melon|jack_o_lantern|note_block|jukebox|bamboo_block|beehive|bee_nest)$/;

const SHOVEL =
	/^(dirt|grass_block|coarse_dirt|rooted_dirt|podzol|mycelium|dirt_path|farmland|sand|red_sand|gravel|clay|soul_sand|soul_soil|snow|snow_block|mud|suspicious_sand|suspicious_gravel)$|_concrete_powder$/;

const HOE = /_leaves$|^(hay_block|sponge|wet_sponge|moss_block|nether_wart_block|warped_wart_block|shroomlight|target|dried_kelp_block)$/;

const PICKAXE =
	/stone|cobble|_ore$|deepslate|andesite|diorite|granite|tuff|calcite|basalt|blackstone|netherrack|_nylium$|brick|terracotta|concrete$|furnace|smoker|ice$|end_stone|prismarine|purpur|quartz|coral_block$|^dead_.*coral|obsidian|anvil|rail|cauldron|^(coal|amethyst|budding_amethyst|iron|gold|diamond|emerald|lapis|redstone|raw_iron|raw_gold|raw_copper|netherite|magma|bone)_block$|copper_(bars|chain)$|^(budding_amethyst|ancient_debris|respawn_anchor|dispenser|dropper|observer|hopper|spawner|enchanting_table|iron_bars|iron_chain|iron_trapdoor)$/;

/** The copper blocks that need a tool: not the door, the torch, the lantern or the golem's statue. */
const COPPER = /^(waxed_)?(exposed_|weathered_|oxidized_)?(copper|(chiseled_|cut_)?copper(_block|_slab|_stairs|_grate|_bulb|_chest|_trapdoor)?|lightning_rod)$/;

/** Blocks a pickaxe is the tool for, or whose names look so, that drop, or drop nothing, whatever breaks them. */
const BY_HAND = /_button$|_pressure_plate$|rail$|ice$|^(glowstone|redstone_wire|redstone_torch|redstone_wall_torch|redstone_lamp|pointed_dripstone|reinforced_deepslate)$|^infested_/;

const DIAMOND = /^(obsidian|crying_obsidian|respawn_anchor|ancient_debris|netherite_block)$/;

const IRON = /^(deepslate_)?(gold|diamond|redstone|emerald)_ore$|^(gold|diamond|emerald|raw_gold)_block$/;

const STONE = /^(deepslate_)?(iron|lapis|copper)_ore$|^(iron|lapis|raw_iron|raw_copper)_block$/;

/** How `block` (a game id such as `oak_log`) is mined, or undefined for one that needs no tool: leaves of nothing, flowers, or a block this table does not know. */
export const toolPlan = (block: string): ToolPlan | undefined => {
	if (AXE.test(block)) return { kind: "axe", minTier: 0, required: false };

	if (SHOVEL.test(block)) return { kind: "shovel", minTier: 0, required: false };

	if (HOE.test(block)) return { kind: "hoe", minTier: 0, required: false };

	if (!PICKAXE.test(block) && !COPPER.test(block)) return undefined;
	const minTier = DIAMOND.test(block) ? 3 : IRON.test(block) ? 2 : STONE.test(block) || COPPER.test(block) ? 1 : 0;

	return { kind: "pickaxe", minTier, required: !BY_HAND.test(block) };
};

/** The best tool of `plan`'s kind among the item ids `held`, one that harvests the block when the plan requires it; undefined when none does. */
export const bestTool = (plan: ToolPlan, held: readonly string[]): string | undefined => {
	const material = MATERIALS.find((each) => held.includes(`${each}_${plan.kind}`) && (!plan.required || TIERS[each] >= plan.minTier));

	return material === undefined ? undefined : `${material}_${plan.kind}`;
};

/** The least tool that harvests a block of `plan`, as an item id: `stone_pickaxe`. */
export const leastTool = (plan: ToolPlan): string => {
	const material = [...MATERIALS].reverse().find((each) => TIERS[each] >= plan.minTier);

	return `${material ?? "wooden"}_${plan.kind}`;
};
