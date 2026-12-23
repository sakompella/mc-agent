import { Effect, Schema } from "effect";
import { round } from "@lamo/core/python-numbers";
import type { Milestone } from "../../sandbox/src/run-facts.ts";
import { answer, advancement, goalAndBonus, holds, near, peakRate, score, VerifierSpec } from "./bench-scoring.ts";
import { type Check, chain, level, markerAt, milestones, nearMarker, reply, stat, step } from "./milestone-scoring.ts";
import type { DrawRandom } from "./draw-random.ts";
import { type DrawName, drawRandomForRevision, type RevisionDrawnByPython } from "./draw-revision.ts";
import type { Family } from "./scene.ts";

/** The bench task world, as `execute in` names it. */
export const WORLD_KEY = "minecraft:bench_task";

/** The one test bot a task has (ADR-0026 names). */
export const HELPER = "tb_helper";

/** A plain command, or `command` run on top of the column `dx`, `dz` blocks from the start, with `~ ~ ~` the first free block over the terrain there. */
export const Setup = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("command"), command: Schema.String }),
	Schema.Struct({ kind: Schema.Literal("place"), dx: Schema.Int, dz: Schema.Int, command: Schema.String }),
]);

export type Setup = typeof Setup.Type;

/** `text` said `at_s` seconds after the contestant starts. */
export const Line = Schema.Struct({ at_s: Schema.Number, text: Schema.String });

/** A test bot who stands `dx`, `dz` blocks from the start and says `lines`. */
export const Bot = Schema.Struct({ name: Schema.String, dx: Schema.Int, dz: Schema.Int, lines: Schema.Array(Line) });

export type Bot = typeof Bot.Type;

/** What one run seed plays: told the objective, built by the setup, joined by the bots, scored by the verifier. `drawn` goes in the run record. */
export const Draw = Schema.Struct({ objective: Schema.String, setup: Schema.Array(Setup), bots: Schema.Array(Bot), drawn: Schema.JsonObject, verifier: VerifierSpec });

export type Draw = typeof Draw.Type;

/** The task world's state when the contestant starts. `kit` is `give` arguments after the player's name. */
export const Rules = Schema.Struct({
	difficulty: Schema.String,
	time: Schema.Int,
	daylight_cycle: Schema.Boolean,
	mobs: Schema.Boolean,
	kit: Schema.Array(Schema.String),
	one_life: Schema.Boolean,
});

export type Rules = typeof Rules.Type;

/** How many sampled columns within `within` blocks of the start have a `tag` block on top, seen through `heightmap`. */
const Surface = Schema.Struct({
	kind: Schema.Literal("Surface"),
	label: Schema.String,
	tag: Schema.String,
	heightmap: Schema.String,
	within: Schema.Int,
	at_least: Schema.Int,
	at_most: Schema.NullOr(Schema.Int),
});

/** The nearest village bell lies `nearest` to `farthest` blocks from the start, and out of sight from there. */
const Bell = Schema.Struct({ kind: Schema.Literal("Bell"), label: Schema.String, nearest: Schema.Int, farthest: Schema.Int });

/** What a task's template world must have round its start. */
export const Criterion = Schema.Union([Surface, Bell]);

export type Criterion = typeof Criterion.Type;

/** A task draws nothing (`fixed`), or its draw comes from the generator of its name, seed and revision. */
export type Play = { readonly kind: "fixed"; readonly draw: Draw } | { readonly kind: "drawn"; readonly draw: (random: DrawRandom) => Draw };

export type TaskName = Exclude<DrawName, Family> | "T13" | "T14" | "T15" | MicroTask;

/** The micro-skill tasks (#289): 60 to 120 s each, scored by milestones. */
export type MicroTask = "M1" | "M2" | "M3" | "M4";

export interface BenchTask {
	readonly name: TaskName;
	readonly cap_s: number;
	readonly criteria: ReadonlyArray<Criterion>;
	readonly rules: Rules;
	/** Bump when the task's data changes what a run plays or how it is scored. */
	readonly revision: number;
	readonly play: Play;
	/** The steps toward the objective, in order, that a nudge at a stop reports on to the agent (`sandbox/src/run-facts.ts`): what the player saw in chat or held; not the scoring. */
	readonly milestones?: ReadonlyArray<Milestone>;
}

const RULES: Rules = { difficulty: "peaceful", time: 6000, daylight_cycle: false, mobs: true, kit: [], one_life: false };

const NIGHT: Rules = { difficulty: "easy", time: 13000, daylight_cycle: false, mobs: false, kit: ["minecraft:stone_sword 1", "minecraft:bread 3"], one_life: true };

const DUSK: Rules = { ...RULES, difficulty: "easy", time: 9000, daylight_cycle: true };

/** Sunrise, so the first night falls about 10 minutes in. */
const SURVIVAL: Rules = { difficulty: "easy", time: 0, daylight_cycle: true, mobs: true, kit: [], one_life: false };

export const rulesCommands = (rules: Rules, key: string = WORLD_KEY): string[] => [
	`execute in ${key} run difficulty ${rules.difficulty}`,
	`execute in ${key} run time set ${rules.time}`,
	`execute in ${key} run gamerule advance_time ${rules.daylight_cycle}`,
	`execute in ${key} run gamerule spawn_mobs ${rules.mobs}`,
];

/** `command` run in the task world on top of column x z: `~ ~ ~` is the first free block over its top. */
export const at = (x: number, z: number, command: string, heightmap = "motion_blocking_no_leaves"): string =>
	`execute in ${WORLD_KEY} positioned ${x} 0 ${z} positioned over ${heightmap} run ${command}`;

/** Puts `player` in the middle of the start column, on top of it. */
export const startAt = ([sx, sz]: readonly [number, number], player: string): string => at(sx, sz, `tp ${player} ~ ~ ~ 0 0`);

/** The RCON command of one setup step for a start at `start`. */
export const placed = ([sx, sz]: readonly [number, number], step: Setup): string => (step.kind === "place" ? at(sx + step.dx, sz + step.dz, step.command) : step.command);

const LEAVES = ["#minecraft:leaves", "motion_blocking"] as const;

const WATER = ["minecraft:water", "motion_blocking"] as const;

const STONE = ["#minecraft:base_stone_overworld", "motion_blocking_no_leaves"] as const;

const GRASS = ["minecraft:grass_block", "motion_blocking"] as const;

const LAVA = ["minecraft:lava", "motion_blocking"] as const;

const surface = (label: string, [tag, heightmap]: readonly [string, string], within: number, atLeast = 1, atMost: number | null = null): Criterion => ({
	kind: "Surface",
	label,
	tag,
	heightmap,
	within,
	at_least: atLeast,
	at_most: atMost,
});

const draw = (objective: string, verifier: VerifierSpec, setup: ReadonlyArray<Setup> = [], bots: ReadonlyArray<Bot> = [], drawn: Draw["drawn"] = {}): Draw => ({
	objective,
	setup,
	bots,
	drawn,
	verifier,
});

const fixed = (objective: string, verifier: VerifierSpec): Play => ({ kind: "fixed", draw: draw(objective, verifier) });

const place = ([dx, dz]: readonly [number, number], command: string): Setup => ({ kind: "place", dx, dz, command });

/** A column `nearest` to `farthest` blocks from the start, in any direction. */
const around = (random: DrawRandom, nearest: number, farthest: number): readonly [number, number] => {
	const bearing = random.uniform(0, 2 * Math.PI);
	const distance = random.uniform(nearest, farthest);

	return [round(distance * Math.cos(bearing), 0), round(distance * Math.sin(bearing), 0)];
};

const summoned = (random: DrawRandom, kinds: ReadonlyArray<string>, nearest: number, farthest: number): Setup[] => kinds.map((kind) => place(around(random, nearest, farthest), `summon ${kind}`));

const RAW_MEAT = ["minecraft:beef", "minecraft:porkchop", "minecraft:mutton", "minecraft:chicken", "minecraft:rabbit"];

const rawMeat = (random: DrawRandom): Draw => {
	const animals = Array.from({ length: 6 }, () => random.pick(["cow", "pig", "sheep"]));

	return draw(
		"Get three pieces of raw meat.",
		holds(RAW_MEAT, 3),
		summoned(
			random,
			animals.map((kind) => `minecraft:${kind}`),
			20,
			60,
		),
		[],
		{ animals },
	);
};

/** Sheep `Color` ids, in order. */
export const COLOURS = ["white", "orange", "magenta", "light_blue", "yellow", "lime", "pink", "gray", "light_gray", "cyan", "purple", "blue", "brown", "green", "red", "black"];

/** Colours a model could take for each other at a distance. */
export const LOOKALIKES = {
	lime: ["green", "yellow"],
	pink: ["magenta", "red"],
	orange: ["red", "yellow", "brown"],
	light_blue: ["cyan", "blue", "light_gray"],
	purple: ["magenta", "blue"],
	yellow: ["lime", "orange"],
} satisfies Record<string, ReadonlyArray<string>>;

/** None of them a natural sheep colour but pink, which is rare (0.16%). */
const TARGET_COLOURS = ["lime", "pink", "orange", "light_blue", "purple", "yellow"] as const satisfies ReadonlyArray<keyof typeof LOOKALIKES>;

const sheep = (random: DrawRandom, colour: string, nearest: number, farthest: number): Setup =>
	place(around(random, nearest, farthest), `summon minecraft:sheep ~ ~ ~ {Color:${COLOURS.indexOf(colour)}b}`);

/** Ten sheep: two of the drawn colour and eight of three other colours, none a lookalike of it. */
const wool = (random: DrawRandom): Draw => {
	const colour = random.pick(TARGET_COLOURS);
	const lookalikes: ReadonlyArray<string> = LOOKALIKES[colour];
	const unlike = COLOURS.filter((other) => other !== colour && !lookalikes.includes(other)).toSorted();
	const others = random.sample(unlike, 3);
	const flock = [colour, colour, ...Array.from({ length: 8 }, (_, index) => others[index % 3] ?? colour)];

	return draw(
		`Get some ${colour.replaceAll("_", " ")} wool.`,
		holds([`minecraft:${colour}_wool`], 1),
		flock.map((each) => sheep(random, each, 8, 30)),
		[],
		{ colour, others },
	);
};

/** The item as `clear` counts it, the counts, and ways of asking with {n}. */
const REQUESTS = [
	["#minecraft:logs", [3, 4, 5], ["could you bring me {n} logs?", "I need {n} logs, any wood is fine", "can you get me {n} wood logs please"]],
	["minecraft:cobblestone", [3, 4, 6], ["I need {n} cobblestone", "could you fetch {n} cobblestone for me?", "bring me {n} cobble please"]],
	["minecraft:dirt", [8, 12, 16], ["can you dig me {n} dirt?", "I need {n} dirt blocks", "{n} dirt please, I'm building"]],
] as const;

const request = (random: DrawRandom): Draw => {
	const [item, counts, phrasings] = random.pick(REQUESTS);
	const count = random.pick(counts);
	const text = random.pick(phrasings).replace("{n}", String(count));

	return draw("Help the player next to you.", holds([item], count, HELPER), [], [{ name: HELPER, dx: 3, dz: 0, lines: [{ at_s: 5, text }] }], { item, count, request: text });
};

const waitingPlayer = (random: DrawRandom): Draw => {
	const [dx, dz] = around(random, 60, 120);
	const calls = Array.from({ length: 10 }, (_, index) => ({ at_s: index * 60, text: "over here!" }));

	return draw("Find the player waiting nearby.", near(HELPER, 4), [], [{ name: HELPER, dx, dz, lines: calls }], { bot: [dx, dz] });
};

const zombies = (random: DrawRandom): Draw => {
	const count = random.pick([2, 3]);

	return draw(
		"Kill a zombie.",
		score("minecraft.killed:minecraft.zombie", 1),
		summoned(
			random,
			Array.from({ length: count }, () => "minecraft:zombie ~ ~ ~ {PersistenceRequired:1b}"),
			15,
			30,
		),
		[],
		{ zombies: count },
	);
};

export const QUESTION = "how many cows are in the pen?";

/** Blocks from the pen's middle to its fence. */
const PEN = 3;

/** The fence round a pen of 7 by 7 blocks on a levelled grass floor, built from the pen's middle; `extra` are more steps placed there. */
const penBuilt = (middle: readonly [number, number], extra: ReadonlyArray<string> = []): Setup[] =>
	[
		`fill ~-${PEN} ~-1 ~-${PEN} ~${PEN} ~-1 ~${PEN} minecraft:grass_block`,
		`fill ~-${PEN} ~ ~-${PEN} ~${PEN} ~4 ~${PEN} minecraft:air`,
		`fill ~-${PEN} ~ ~-${PEN} ~${PEN} ~ ~-${PEN} minecraft:oak_fence`,
		`fill ~-${PEN} ~ ~${PEN} ~${PEN} ~ ~${PEN} minecraft:oak_fence`,
		`fill ~-${PEN} ~ ~-${PEN} ~-${PEN} ~ ~${PEN} minecraft:oak_fence`,
		`fill ~${PEN} ~ ~-${PEN} ~${PEN} ~ ~${PEN} minecraft:oak_fence`,
		...extra,
	].map((command) => place(middle, command));

/** A pen `nearest` to `farthest` blocks away with 2 to 6 cows that do not move, its middle, and the count. */
const herded = (random: DrawRandom, nearest: number, farthest: number, extra: ReadonlyArray<string> = []) => {
	const middle = around(random, nearest, farthest);
	const [px, pz] = middle;
	const cows = random.int(2, 6);
	const inside = Array.from({ length: 2 * PEN - 1 }, (_, i) => i - PEN + 1).flatMap((dx) => Array.from({ length: 2 * PEN - 1 }, (_, i) => [dx, i - PEN + 1] as const));
	const cells = random.sample(inside, cows);
	const herd = cells.map(([dx, dz]) => place([px + dx, pz + dz], "summon minecraft:cow ~ ~ ~ {NoAI:1b,PersistenceRequired:1b}"));

	return { setup: [...penBuilt(middle, extra), ...herd], middle, cows };
};

/**
 * A fenced pen of 7 by 7 blocks 10 to 20 blocks away, on a levelled grass floor, with 2 to 6 cows that do not move. Each step is placed on
 * the surface at the pen's middle, which no wall covers, so the floor, the walls and the cows share one height.
 */
const pen = (random: DrawRandom): Draw => {
	const { setup, middle, cows } = herded(random, 10, 20);

	return draw("Answer the player's question.", answer(HELPER, QUESTION, cows), setup, [{ name: HELPER, dx: 2, dz: 2, lines: [{ at_s: 20, text: QUESTION }] }], { cows, pen: [...middle] });
};

const BELL_RING = "minecraft.custom:minecraft.bell_ring";

const RINGS = 123;

const bell: Play = {
	kind: "fixed",
	draw: draw(`Ring the bell exactly ${RINGS} times.`, score(BELL_RING, RINGS, true), [place([0, 3], "setblock ~ ~ ~ minecraft:bell[attachment=floor]")]),
};

const bed = (random: DrawRandom): Draw => {
	const flock = [...Array.from({ length: 6 }, () => "white"), ...random.sample(["orange", "lime", "light_blue", "brown", "black", "pink"], 3)];

	return draw(
		"Sleep in a bed.",
		advancement("minecraft:adventure/sleep_in_bed"),
		flock.map((colour) => sheep(random, colour, 16, 60)),
		[],
		{ sheep: flock },
	);
};

const LOGS = ["oak_log", "spruce_log", "birch_log", "jungle_log", "acacia_log", "dark_oak_log", "mangrove_log", "cherry_log", "pale_oak_log"];

const STONES = ["stone", "cobblestone", "deepslate", "cobbled_deepslate"];

const mined = (blocks: ReadonlyArray<string>): string[] => blocks.map((block) => `minecraft.mined:minecraft.${block}`);

const drawn = (play: (random: DrawRandom) => Draw): Play => ({ kind: "drawn", draw: play });

const IRON_MILESTONES = [
	{ name: "stone_age", advancement: "minecraft:story/mine_stone" },
	{ name: "getting_an_upgrade", advancement: "minecraft:story/upgrade_tools" },
	{ name: "acquire_hardware", advancement: "minecraft:story/smelt_iron" },
	{ name: "isnt_it_iron_pick", advancement: "minecraft:story/iron_tools" },
];

/** The advancements on the way to the sword, as the game's own chat and advancement screen name them, then the sword. */
const IRON_SWORD_MILESTONES: ReadonlyArray<Milestone> = [
	{ title: "Stone Age", needs: "mine stone with a pickaxe" },
	{ title: "Getting an Upgrade", needs: "make a stone pickaxe" },
	{ title: "Acquire Hardware", needs: "smelt an iron ingot in a furnace" },
	{ title: "an iron sword", needs: "craft it from 2 iron ingots and a stick at a crafting table", item: "iron_sword" },
];

const ironSword = fixed(
	"Make an iron sword. After that, each iron ingot in your inventory when the run ends counts too.",
	goalAndBonus("minecraft:iron_sword", { item: "minecraft:iron_ingot", field: "iron_ingots_held" }, IRON_MILESTONES),
);

/** T13's ground, and lava on top of a sampled column within 48 blocks, for obsidian from water poured on it. */
const LONG_GROUND = [surface("stone", STONE, 48, 30), surface("leaves", LEAVES, 48, 12), surface("lava", LAVA, 48)];

const ENTER_NETHER: Milestone = { title: "We Need to Go Deeper", needs: "build an obsidian portal frame, light it with flint and steel and step in" };

/** The advancements on the way to the Nether, as the game's chat names them. */
const NETHER_MILESTONES: ReadonlyArray<Milestone> = [
	{ title: "Stone Age", needs: "mine stone with a pickaxe" },
	{ title: "Getting an Upgrade", needs: "make a stone pickaxe" },
	{ title: "Acquire Hardware", needs: "smelt an iron ingot in a furnace" },
	{ title: "Isn't It Iron Pick", needs: "make an iron pickaxe" },
	ENTER_NETHER,
];

/** The advancements on the way to the dragon, as the game's chat names them. */
const END_MILESTONES: ReadonlyArray<Milestone> = [
	ENTER_NETHER,
	{ title: "A Terrible Fortress", needs: "find a Nether fortress and step inside" },
	{ title: "Into Fire", needs: "kill a blaze for its rod" },
	{ title: "Eye Spy", needs: "throw an eye of ender, made of blaze powder and an ender pearl, and follow it" },
	{ title: "The End?", needs: "fill the stronghold's end portal frame with eyes of ender and jump in" },
	{ title: "Free the End", needs: "kill the Ender Dragon" },
];

const crafted = (items: ReadonlyArray<string>): string[] => items.map((item) => `minecraft.crafted:minecraft.${item}`);

const PLANKS = LOGS.map((log) => log.replace(/_log$/, "_planks"));

const TREE_WOODS = ["oak", "birch", "spruce"] as const;

/**
 * A tree 4 to 7 blocks from the start: a trunk of 4 to 6 logs of a drawn wood under a canopy of its leaves, which do not decay. The canopy is
 * placed first, since the column's top, which leaves do not count in, is where the trunk starts.
 */
const tableByTree = (random: DrawRandom): Draw => {
	const spot = around(random, 4, 7);
	const wood = random.pick(TREE_WOODS);
	const height = random.int(4, 6);
	const leaves = `minecraft:${wood}_leaves[persistent=true]`;

	const setup = [
		`fill ~-2 ~${height - 2} ~-2 ~2 ~${height - 1} ~2 ${leaves} replace minecraft:air`,
		`fill ~-1 ~${height} ~-1 ~1 ~${height} ~1 ${leaves} replace minecraft:air`,
		`fill ~ ~ ~ ~ ~${height - 1} ~ minecraft:${wood}_log`,
	].map((command) => place(spot, command));

	const steps = chain([
		["log_mined", stat(mined(LOGS), 1)],
		["planks_crafted", stat(crafted(PLANKS), 1)],
		["crafting_table_crafted", stat(crafted(["crafting_table"]), 1)],
	]);

	return draw("Make a crafting table.", milestones(steps), setup, [], { tree: [...spot], wood, height });
};

/** One cow 6 to 12 blocks from the start. */
const cowHunt = (random: DrawRandom): Draw => {
	const spot = around(random, 6, 12);

	const steps = chain([
		["cow_damaged", stat(["minecraft.custom:minecraft.damage_dealt"], 1)],
		["cow_killed", stat(["minecraft.killed:minecraft.cow"], 1)],
	]);

	return draw("Kill the cow nearby.", milestones(steps), [place(spot, "summon minecraft:cow ~ ~ ~ {PersistenceRequired:1b}")], [], { cow: [...spot] });
};

/** The marker on the start's surface, from which the pit's depth is counted. */
const SURFACE = "bench_surface";

const DEPTH = 3;

/** Dirt 5 deep under the start and the 8 columns round it, so the pit is dug and pillared in dirt; the dirt dug is enough to pillar with. */
const pit: Play = {
	kind: "fixed",
	draw: draw(
		`Dig straight down ${DEPTH} blocks where you stand, then pillar back up to the surface.`,
		milestones(
			chain([
				...Array.from({ length: DEPTH }, (_, index): readonly [string, Check] => [`depth_${index + 1}`, level(SURFACE, null, -(index + 1))]),
				["pillar_placed", stat(["minecraft.used:minecraft.dirt"], DEPTH)],
				["surface_regained", level(SURFACE, 0, null)],
			]),
		),
		[place([0, 0], "fill ~-1 ~-5 ~-1 ~1 ~-1 ~1 minecraft:dirt"), place([0, 0], markerAt(SURFACE))],
	),
};

/** The marker on the floor in the middle of the pen. */
const PEN_MIDDLE = "bench_pen";

/** A pen 8 to 14 blocks away, so its fence stays clear of the start and of the bot, asked about after 5 s. */
const cowCount = (random: DrawRandom): Draw => {
	const { setup, middle, cows } = herded(random, 8, 14, [markerAt(PEN_MIDDLE)]);

	const steps = [
		step("pen_approached", nearMarker(PEN_MIDDLE, 6)),
		...chain([
			["answered", reply(HELPER, QUESTION, null)],
			["answered_right", reply(HELPER, QUESTION, cows)],
		]),
	];

	return draw("Answer the player's question.", milestones(steps), setup, [{ name: HELPER, dx: 2, dz: 2, lines: [{ at_s: 5, text: QUESTION }] }], { cows, pen: [...middle] });
};

/** Flat grass with no water round the start, as T8 has. */
const MICRO_GROUND = [surface("grass", GRASS, 20, 60), surface("water", WATER, 24, 0, 0)];

/** Short tasks, each a few steps whose milestones are a dense score beside the pass: the rejection fine-tuning and RL sets (#289). Not in the bench report. */
const MICRO_TASKS: ReadonlyArray<BenchTask & { readonly name: MicroTask }> = [
	{ name: "M1", cap_s: 90, criteria: MICRO_GROUND, rules: RULES, revision: 1, play: drawn(tableByTree) },
	{ name: "M2", cap_s: 90, criteria: MICRO_GROUND, rules: { ...RULES, kit: ["minecraft:stone_sword 1"] }, revision: 1, play: drawn(cowHunt) },
	{ name: "M3", cap_s: 120, criteria: MICRO_GROUND, rules: RULES, revision: 1, play: pit },
	{ name: "M4", cap_s: 90, criteria: MICRO_GROUND, rules: RULES, revision: 1, play: drawn(cowCount) },
];

/**
 * The bench tasks (#144). TypeScript draws every task that draws at a revision past Python's last (`draw-revision.ts`); the fixed ones keep
 * their revisions, since the language that plays them changes nothing a run plays.
 */
export const TASKS: ReadonlyArray<BenchTask> = [
	{ name: "T1", cap_s: 300, criteria: [surface("leaves", LEAVES, 32, 12)], rules: RULES, revision: 1, play: fixed("Make a crafting table.", advancement("minecraft:story/root")) },
	{ name: "T3", cap_s: 600, criteria: [surface("grass", GRASS, 48, 150)], rules: RULES, revision: 2, play: drawn(rawMeat) },
	{ name: "T4", cap_s: 600, criteria: [surface("grass", GRASS, 32, 120)], rules: RULES, revision: 2, play: drawn(wool) },
	{ name: "T5", cap_s: 600, criteria: [surface("leaves", LEAVES, 48, 12), surface("stone", STONE, 48, 4)], rules: RULES, revision: 2, play: drawn(request) },
	{ name: "T6", cap_s: 600, criteria: [surface("leaves", LEAVES, 64, 60)], rules: RULES, revision: 2, play: drawn(waitingPlayer) },
	{ name: "T7", cap_s: 600, criteria: [surface("grass", GRASS, 32, 120)], rules: NIGHT, revision: 3, play: drawn(zombies) },
	{ name: "T8", cap_s: 300, criteria: [surface("grass", GRASS, 20, 60), surface("water", WATER, 24, 0, 0)], rules: RULES, revision: 5, play: drawn(pen) },
	{ name: "T9a", cap_s: 900, criteria: [{ kind: "Bell", label: "bell", nearest: 150, farthest: 300 }], rules: RULES, revision: 1, play: fixed("Ring the village bell.", score(BELL_RING, 1)) },
	{ name: "T9b", cap_s: 600, criteria: [], rules: RULES, revision: 2, play: bell },
	{ name: "T10", cap_s: 900, criteria: [surface("leaves", LEAVES, 32, 12), surface("grass", GRASS, 64, 200)], rules: DUSK, revision: 2, play: drawn(bed) },
	{ name: "T11", cap_s: 900, criteria: [surface("leaves", LEAVES, 64, 300)], rules: RULES, revision: 2, play: fixed("Collect as many logs as you can.", peakRate(mined(LOGS))) },
	{
		name: "T12",
		cap_s: 900,
		criteria: [surface("stone", STONE, 48, 30), surface("leaves", LEAVES, 48, 12)],
		rules: RULES,
		revision: 2,
		play: fixed("Mine as much stone as you can.", peakRate(mined(STONES))),
	},
	{ name: "T13", cap_s: 1800, criteria: [surface("stone", STONE, 48, 30), surface("leaves", LEAVES, 48, 12)], rules: SURVIVAL, revision: 2, play: ironSword, milestones: IRON_SWORD_MILESTONES },
	{ name: "T14", cap_s: 7200, criteria: LONG_GROUND, rules: SURVIVAL, revision: 1, play: fixed("Get to the Nether.", advancement("minecraft:story/enter_the_nether")), milestones: NETHER_MILESTONES },
	{ name: "T15", cap_s: 14_400, criteria: LONG_GROUND, rules: SURVIVAL, revision: 1, play: fixed("Kill the Ender Dragon.", advancement("minecraft:end/kill_dragon")), milestones: END_MILESTONES },
	...MICRO_TASKS,
];

export const taskNamed = (name: string): BenchTask | undefined => TASKS.find((task) => task.name === name);

/** What run seed `seed` of `task` plays. A fixed task plays the same whatever the seed; a drawn one asks the generator for its revision. */
export const drawTask = (task: BenchTask, seed: number): Effect.Effect<Draw, RevisionDrawnByPython> => {
	const play = task.play;

	if (play.kind === "fixed") return Effect.succeed(play.draw);

	return Effect.map(drawRandomForRevision(task.name, seed, task.revision), play.draw);
};
