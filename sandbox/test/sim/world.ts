import type { Crosshair } from "../../src/bridge/crosshair.ts";
import type { TapKey } from "../../src/bridge/domain.ts";
import { headingOf, verticalOf } from "../../../mcsdk/src/around.ts";
import type { Around, AroundBlock, AroundEntity, AroundSpot, Camera, Coordinates, HeightGrid, InBlock, NearCell, VisibleSurface } from "../../../mcsdk/src/public.ts";
import type { BridgeInput, BridgeKey, Turn } from "../../src/bridge/port.ts";
import { FULL_HUD, initialScreen, type ScreenKind, type ScreenState, type SlotGroup, type SlotState } from "../../src/bridge/screen.ts";
import type { Rendered } from "./render.ts";

/** Things that happen to the agent whatever it does. Times are ms from the start of the world. */
export type WorldEvent = { at: number; kind: "die" | "owner-appears" | "owner-leaves" };

const range = (n: number, group: SlotGroup) => Array.from({ length: n }, (_, index) => ({ group, index }));

type Place = NonNullable<SlotState["place"]>;

type Stack = { name: string; count: number };

/** The player's own menu as the game lays it out: the result, the 2x2 grid, the armor from the head down, the inventory, the hotbar and the off hand. */
const PLAYER_MENU: readonly Place[] = [...range(1, "result"), ...range(4, "crafting"), ...range(4, "armor").reverse(), ...range(27, "inventory"), ...range(9, "hotbar"), ...range(1, "offhand")];

/** A crafting table's menu: the result, the 3x3 grid, the inventory and the hotbar. */
const TABLE_MENU: readonly Place[] = [...range(1, "result"), ...range(9, "crafting"), ...range(27, "inventory"), ...range(9, "hotbar")];

const MENUS: Partial<Record<ScreenKind, { places: readonly Place[]; title: string; grid: number }>> = {
	inventory: { places: PLAYER_MENU, title: "Inventory", grid: 2 },
	crafting: { places: TABLE_MENU, title: "Crafting", grid: 3 },
};

const MAX_STACK = 64;

/** The few recipes the simulator knows, each a pattern trimmed to its occupied rows and columns. */
const RECIPES: readonly { pattern: readonly (readonly (string | null)[])[]; makes: Stack }[] = [
	{ pattern: [["oak_log"]], makes: { name: "oak_planks", count: 4 } },
	{ pattern: [["oak_planks"], ["oak_planks"]], makes: { name: "stick", count: 4 } },
	{
		pattern: [
			["oak_planks", "oak_planks"],
			["oak_planks", "oak_planks"],
		],
		makes: { name: "crafting_table", count: 1 },
	},
	{
		pattern: [
			["oak_planks", "oak_planks", "oak_planks"],
			[null, "stick", null],
			[null, "stick", null],
		],
		makes: { name: "wooden_pickaxe", count: 1 },
	},
];

/** How much hunger each food the simulator knows gives back. */
const FOODS = new Map([
	["bread", 5],
	["apple", 4],
]);

const EAT_MS = 1600;

/** What a grid of `width` columns makes: the recipe whose pattern is the grid trimmed to its occupied rows and columns. */
const craftedFrom = (grid: readonly (Stack | null)[], width: number): Stack | null => {
	const rows = Array.from({ length: grid.length / width }, (_, row) => grid.slice(row * width, row * width + width).map((stack) => stack?.name ?? null));
	const used = (line: readonly (string | null)[]) => line.some((name) => name !== null);
	const kept = rows.filter(used);
	const columns = Array.from({ length: width }, (_, column) => column).filter((column) => kept.some((row) => row[column] !== null));
	const pattern = JSON.stringify(kept.map((row) => columns.map((column) => row[column] ?? null)));

	return RECIPES.find((recipe) => JSON.stringify(recipe.pattern) === pattern)?.makes ?? null;
};

const placeKey = ({ group, index }: Place): string => `${group}:${index}`;

const TREE_DISTANCES = [12, 9, 15, 8, 11];

const WALK_PER_MS = 0.0043;

/** What part of its speed a player keeps from one 50 ms tick to the next on the ground without a key held, the game's friction of 0.6 times 0.91. */
const SLIDE_KEEP_PER_TICK = 0.546;

/** The speed under which the game stops a player: 0.003 blocks a tick. */
const REST_PER_MS = 0.003 / 50;

const OWNER_DRIFT_PER_MS = 0.003;

const NEAR_BLOCKS = 1.5;

/** The eye's height above the feet, the reach for blocks, and how far a drop is picked up from: the game's. */
const EYE = 1.62;

const REACH = 4.5;

const PICKUP_BLOCKS = 1.3;

/** Half the width of a block and of the player together: the feet cannot come nearer than this to a block's centre along an axis. */
const SOLID = 0.8;

const HALF_FOV = 35;

const degrees = (radians: number): number => (radians * 180) / Math.PI;

const wrap = (angle: number): number => ((((angle + 180) % 360) + 360) % 360) - 180;

/** A column of `height` blocks of `name` standing on the ground with its centre at (`x`, `z`): east and south in the same blocks as the feet. Breaking one takes out the block the crosshair is on (its height level, in `broken`), and the rest stay where they are. A `barrier` stops the feet like a block but is neither seen nor met by the crosshair, as water or a drop does. */
export type GroveBlock = { name: string; x: number; z: number; height: number; barrier?: true; broken?: number[]; floor?: number };

/** The levels a column has, from its `floor` (0 for one that stands on the ground; 1 for leaves at head height with the ground free below) up to its `height`. */
const levelsOf = (block: GroveBlock): number[] => Array.from({ length: block.height - (block.floor ?? 0) }, (_, level) => (block.floor ?? 0) + level);

/** A mob standing at (`x`, `z`) on the ground, 1.8 blocks tall. An attack lands on it only while the crosshair is on it within 3 blocks, once in `MOB_HIT_MS`; `hits` counts them. */
export type Mob = { kind: string; x: number; z: number; hits: number };

/** The most blocks away an attack reaches a mob, the height of a mob, and how long an attack held on one takes to land. */
const MOB_REACH = 3;

const MOB_HEIGHT = 1.8;

const MOB_HIT_MS = 500;

/** What the camera's ray meets in the grove: the column, how far along the ray (to its near face), and the height the ray reaches it at. */
type RayHit = { block: GroveBlock; along: number; reach: number; level: number };

const CHOP_MS = 1600;

/** How long a block of leaves takes to break, and what it drops: leaves go quickly and drop a stick. */
const LEAVES_MS = 300;

const breakMs = (name: string): number => (name.endsWith("_leaves") ? LEAVES_MS : CHOP_MS);

const DYING_MS = 600;

const FLASH_MS = 300;

const MAX_HEALTH = 20;

export type WorldOptions = {
	/** The client respawns the agent after this long on the death screen. Null leaves the death screen up until a respawn tap. */
	autoRespawnMs?: number | null;
	/** Walls on every side: held movement keys do not move the feet. */
	boxedIn?: boolean;
};

/** A very small world: trees to walk to and chop, an owner who walks away, a death. It exists to give frames and screen states something to show. */
export class World {
	private shown: ScreenKind = "game";
	/** Numbers the open screen as the mod's `X-Screen-Id` does: it changes whenever another screen opens, the game world included. */
	screenId = 1;
	scene = 1;
	health = MAX_HEALTH;
	hunger = MAX_HEALTH;
	/** The selected hotbar slot, 0 to 8. */
	selected = 0;
	/** The player's own stacks by group and index: hotbar, inventory, armor and off hand. */
	readonly items = new Map<string, Stack>();
	/** The open menu's crafting grid, row by row, and the stack on the cursor. */
	grid: (Stack | null)[] = [];
	carried: Stack | null = null;
	/** Walls on every side: held movement keys do not move the feet. */
	boxedIn: boolean;
	/** The HUD's air, null while it is not shown. */
	air: number | null = null;
	/** The distance in whole blocks the crosshair reports for the log: a real one flickers with the feet's place. */
	crosshairBlocks = 1;
	target: Rendered["target"] = "tree";
	/** Columns of blocks the player walks among, in place of the one tree: the crosshair, the visible surfaces, walking and mining follow them. */
	grove: GroveBlock[] | null = null;
	/** The items lying on the ground, which the player picks up by walking within a block of them. */
	readonly drops: { name: string; x: number; z: number }[] = [];

	/** Mobs on the ground of the grove: the crosshair meets them, and an attack held on one hits it. */
	mobs: Mob[] = [];
	private mobMs = 0;

	/** What the crosshair was on at each tick the attack key was held in the grove: a block's or mob's name, or `nothing`. */
	readonly swungAt = new Set<string>();
	private chopped: GroveBlock | null = null;
	private level = 0;
	distance = TREE_DISTANCES[0] ?? 12;
	private treeNo = 0;
	private chopMs = 0;
	private eatMs = 0;
	private dyingMs = 0;
	private deadMs = 0;
	private fired = 0;
	/** System messages the game's chat received and the mod has not yet handed over. */
	private systemMessages: string[] = [];
	/** What the evaluator would know. The agent never reads it. */
	readonly evaluator = { family: "forest", seed: 4242001, scene_digest: "world-digest-canary", x: 123.5, y: 64, z: -77.25 };
	readonly deaths: number[] = [];
	readonly taps: TapKey[] = [];
	/** The clicks the open screen took, with the screen id they landed on. */
	readonly clicks: (Extract<BridgeInput, { kind: "click" }> & { screen: number })[] = [];
	readonly looks: number[] = [];
	/** Degrees below level, -90 to 90, which the game clamps a turn to. */
	private pitch = 0;
	/** Degrees turned right from south, as many turns as the looks made. */
	private yaw = 0;
	travelled = 0;
	/** Where the player's feet are, in blocks: x east, y up, z south. The mod never reports it, only parts of it. */
	feet = { x: 8.3, y: 64, z: -3.6 };

	/** The world spawn the run starts at, from which the mod reports the feet when the run asks for coordinates. */
	readonly spawn = { x: 8.3, z: -3.6 };
	/** How fast the feet move along the camera's facing and to its right, in blocks a millisecond: a held key sets it, and without one it slides to rest. */
	private velocity = { along: 0, aside: 0 };

	constructor(
		private readonly script: readonly WorldEvent[] = [],
		private readonly options: WorldOptions = {},
	) {
		this.boxedIn = options.boxedIn === true;
	}

	get screen(): ScreenKind {
		return this.shown;
	}

	/** Opening a menu starts with an empty grid; closing one puts the grid and the cursor's stack back in the inventory, as the game does. */
	set screen(kind: ScreenKind) {
		if (kind === this.shown) return;
		this.screenId += 1;

		for (const stack of [...this.grid, this.carried]) if (stack !== null) this.give(stack);
		this.carried = null;
		this.shown = kind;
		this.grid = Array.from({ length: (MENUS[kind]?.grid ?? 0) ** 2 }, () => null);
	}

	/** How many Oak Logs the first hotbar slot holds; setting it fills or empties that slot. */
	get wood(): number {
		const first = this.items.get("hotbar:0");

		return first?.name === "oak_log" ? first.count : 0;
	}

	set wood(count: number) {
		this.put({ group: "hotbar", index: 0 }, count > 0 ? { name: "oak_log", count } : null);
	}

	/** Puts `stack` in the player's own slots as a pickup does: onto stacks of its kind, then into the first empty slot, the hotbar first. */
	give(stack: Stack, order: readonly SlotGroup[] = ["hotbar", "inventory"]): void {
		const places = order.flatMap((group) => range(group === "hotbar" ? 9 : 27, group));
		let left = stack.count;

		for (const place of [...places.filter((p) => this.stackAt(p)?.name === stack.name), ...places.filter((p) => this.stackAt(p) === null)]) {
			const held = this.stackAt(place)?.count ?? 0;
			const moved = Math.min(left, MAX_STACK - held);

			if (moved > 0) this.put(place, { name: stack.name, count: held + moved });
			left -= moved;

			if (left === 0) return;
		}
	}

	private stackAt(place: Place): Stack | null {
		if (place.group === "crafting") return this.grid[place.index] ?? null;

		if (place.group === "result") return craftedFrom(this.grid, MENUS[this.screen]?.grid ?? 1);

		return this.items.get(placeKey(place)) ?? null;
	}

	private put(place: Place, stack: Stack | null): void {
		if (place.group === "crafting") this.grid[place.index] = stack;
		else if (stack === null) this.items.delete(placeKey(place));
		else this.items.set(placeKey(place), stack);
	}

	private get autoRespawnMs(): number | null {
		return this.options.autoRespawnMs === undefined ? 1500 : this.options.autoRespawnMs;
	}

	rendered(): Rendered {
		return {
			screen: this.screen,
			flash: this.dyingMs > DYING_MS - FLASH_MS,
			scene: this.scene,
			target: this.target,
			near: this.target !== "none" && this.distance <= NEAR_BLOCKS,
			crack: Math.min(4, Math.floor(this.chopMs / (CHOP_MS / 4))),
			wood: this.wood,
			hearts: Math.ceil(this.health / 2),
			view: Math.round((20 - Math.min(20, this.distance)) * 2),
		};
	}

	/** Where the camera points, as the mod reports it: to a tenth of a degree, yaw within one turn. */
	camera(): Camera {
		const yawTenths = ((((Math.round(this.yaw * 10) + 1800) % 3600) + 3600) % 3600) - 1800;

		return { pitch: Math.round(this.pitch * 10) / 10, yaw: yawTenths / 10 };
	}

	/**
	 * The height grid the mod reports, its rows showing nothing and its near ground from the grove: the feet's column and three along each way the move keys walk. A barrier named `water` or `lava` is a pool
	 * of it a block deep; every other column is level ground.
	 */
	heightGrid(): HeightGrid {
		const yaw = (this.yaw * Math.PI) / 180;

		const cell = (x: number, z: number): NearCell => {
			const pool = (this.grove ?? []).find((block) => block.barrier === true && Math.abs(x - block.x) < 0.5 && Math.abs(z - block.z) < 0.5);

			return pool?.name === "water" || pool?.name === "lava" ? { ground: "-1", fluid: pool.name } : { ground: "0" };
		};

		const way = (turn: number): NearCell[] => [1, 2, 3].map((ahead) => cell(this.feet.x - Math.sin(yaw + turn) * ahead, this.feet.z + Math.cos(yaw + turn) * ahead));

		return {
			turn: "grid lined up with your view",
			rows: Array.from({ length: 5 }, () => ["?", "?", "?", "?", "?"]),
			near: { here: cell(this.feet.x, this.feet.z), forward: way(0), back: way(Math.PI), left: way(-Math.PI / 2), right: way(Math.PI / 2) },
		};
	}

	/** What the camera's ray meets in the grove: the nearest column it passes through at the height the pitch gives it. */
	private ray(): RayHit | null {
		const yaw = (this.yaw * Math.PI) / 180;
		const rise = Math.tan((this.pitch * Math.PI) / 180);
		let nearest: RayHit | null = null;

		for (const block of (this.grove ?? []).filter((each) => each.barrier !== true)) {
			const dx = block.x - this.feet.x;
			const dz = block.z - this.feet.z;
			const along = -dx * Math.sin(yaw) + dz * Math.cos(yaw);
			const across = dx * Math.cos(yaw) + dz * Math.sin(yaw);
			const face = Math.max(0, along - 0.5);
			const height = EYE - face * rise;

			if (
				along < 0.3 ||
				Math.abs(across) > 0.5 ||
				height < (block.floor ?? 0) ||
				height >= block.height ||
				block.broken?.includes(Math.floor(height)) === true ||
				(nearest !== null && nearest.along <= along)
			)
				continue;
			nearest = { block, along, reach: Math.hypot(face, EYE - height), level: Math.floor(height) };
		}

		return nearest;
	}

	/** What the camera's ray meets among the mobs: the nearest one within the height of a mob, and how far along the ray it is. */
	private mobRay(): { mob: Mob; along: number } | null {
		const yaw = (this.yaw * Math.PI) / 180;
		const rise = Math.tan((this.pitch * Math.PI) / 180);
		let nearest: { mob: Mob; along: number } | null = null;

		for (const mob of this.mobs) {
			const dx = mob.x - this.feet.x;
			const dz = mob.z - this.feet.z;
			const along = -dx * Math.sin(yaw) + dz * Math.cos(yaw);
			const across = dx * Math.cos(yaw) + dz * Math.sin(yaw);
			const height = EYE - Math.max(0, along - 0.4) * rise;

			if (along < 0.3 || Math.abs(across) > 0.4 || height < 0 || height > MOB_HEIGHT || (nearest !== null && nearest.along <= along)) continue;
			nearest = { mob, along };
		}

		return nearest;
	}

	/** What is in sight in every direction as the mod's around read gives it: the grove's columns and the mobs, nearest first, three places of one id at least 3 blocks apart, each with the turn that puts the crosshair on it. */
	around(): Around {
		const spot = (x: number, z: number, middle: number) => {
			const dx = x - this.feet.x;
			const dz = z - this.feet.z;
			const flat = Math.hypot(dx, dz);
			const turn = { yaw: Math.round(wrap(degrees(Math.atan2(-dx, dz)) - this.yaw)), pitch: Math.round(degrees(Math.atan2(EYE - middle, flat)) - this.pitch) };
			const spotted: AroundSpot = { blocks: Math.round(Math.hypot(flat, EYE - middle) * 10) / 10, turn, heading: headingOf(turn) };
			const vertical = verticalOf(turn);

			if (vertical !== undefined) spotted.vertical = vertical;

			return spotted;
		};

		const away = (x: number, z: number) => Math.hypot(x - this.feet.x, z - this.feet.z);
		const placed: { x: number; z: number; block: AroundBlock }[] = [];

		for (const column of (this.grove ?? []).filter((each) => each.barrier !== true).toSorted((a, b) => away(a.x, a.z) - away(b.x, b.z))) {
			const standing = levelsOf(column).filter((level) => column.broken?.includes(level) !== true);
			const same = placed.filter((each) => each.block.name === column.name);

			if (standing.length === 0 || same.length >= 3 || same.some((each) => Math.hypot(each.x - column.x, each.z - column.z) < 3)) continue;
			placed.push({ x: column.x, z: column.z, block: { name: column.name, ...spot(column.x, column.z, standing.reduce((sum, level) => sum + level, 0) / standing.length + 0.5) } });
		}

		const entities: AroundEntity[] = this.mobs.map((mob) => ({ kind: mob.kind, ...spot(mob.x, mob.z, MOB_HEIGHT / 2) })).toSorted((a, b) => a.blocks - b.blocks);

		return { blocks: placed.map(({ block }) => block).toSorted((a, b) => a.blocks - b.blocks), entities };
	}

	/** The columns in view as the mod's surfaces read gives them: those within the field of view and not behind a nearer column, with the turn that centres each one. */
	visibleSurfaces(frame: { width: number; height: number }): VisibleSurface[] {
		const yaw = (this.yaw * Math.PI) / 180;

		const placed = (this.grove ?? [])
			.filter((each) => each.barrier !== true)
			.map((block) => {
				const dx = block.x - this.feet.x;
				const dz = block.z - this.feet.z;

				return { block, along: -dx * Math.sin(yaw) + dz * Math.cos(yaw), across: dx * Math.cos(yaw) + dz * Math.sin(yaw), bearing: degrees(Math.atan2(-dx, dz)) };
			});

		return placed.flatMap(({ block, along, across, bearing }) => {
			const turnYaw = wrap(bearing - this.yaw);
			const hidden = placed.some((other) => other.along < along && other.along > 0.3 && Math.abs(other.across - (across * other.along) / along) < 0.55);

			if (along < 0.6 || Math.abs(turnYaw) > HALF_FOV || along > 40 || hidden) return [];
			const face = Math.max(0.2, along - 0.5);
			const cells = Math.max(1, Math.min(576, Math.round(240 / (face + 1))));
			const centre = frame.width / 2 + (turnYaw / HALF_FOV) * (frame.width / 2);
			const half = Math.max(2, Math.round(cells / 2));
			const standing = levelsOf(block).filter((level) => block.broken?.includes(level) !== true);
			const middle = standing.length === 0 ? 0 : standing.reduce((sum, level) => sum + level, 0) / standing.length + 0.5;
			const reach = Math.hypot(face, EYE - middle);

			const surface: VisibleSurface = {
				name: block.name,
				box: {
					left: Math.max(0, Math.round(centre) - half),
					top: Math.round(frame.height / 2) - half,
					right: Math.min(frame.width, Math.round(centre) + half),
					bottom: Math.round(frame.height / 2) + half,
				},
				cells,
				turn: { yaw: Math.round(turnYaw), pitch: Math.round(degrees(Math.atan((EYE - middle) / face)) - this.pitch) },
			};

			if (reach <= 12) surface.blocks = Math.round(reach);

			return [surface];
		});
	}

	/** What the crosshair meets: the tree's log once it is near enough to chop, and nothing before; in a grove, the column the camera's ray passes through. */
	crosshair(): Crosshair {
		if (this.grove !== null) {
			const hit = this.ray();
			const mob = this.mobRay();

			if (mob !== null && (hit === null || mob.along < hit.along)) {
				const target: Crosshair = { kind: "target", name: mob.mob.kind, inReach: mob.along <= MOB_REACH };

				if (mob.along <= 12) target.blocks = Math.round(mob.along);

				return target;
			}

			if (hit === null) return { kind: "nothing" };
			const target: Crosshair = { kind: "target", name: hit.block.name, inReach: hit.reach <= REACH };

			if (hit.reach <= 12) target.blocks = Math.round(hit.reach);

			return target;
		}

		return this.target === "tree" && this.distance <= NEAR_BLOCKS ? { kind: "target", name: "oak_log", blocks: this.crosshairBlocks, inReach: true } : { kind: "nothing" };
	}

	/** The feet from the world spawn to a tenth, as the mod reports them to a run with the `coordinates` read; the height is the world's. */
	coordinates(): Coordinates {
		const tenth = (blocks: number): number => Math.round(blocks * 10) / 10;

		return { x: tenth(this.feet.x - this.spawn.x), y: tenth(this.feet.y), z: tenth(this.feet.z - this.spawn.z) };
	}

	/** Where the feet are within their block, as the mod reports it: each coordinate mod 1, to a hundredth. */
	inBlock(): InBlock {
		const part = (blocks: number): number => (((Math.round(blocks * 100) % 100) + 100) % 100) / 100;

		return { x: part(this.feet.x), y: part(this.feet.y), z: part(this.feet.z) };
	}

	/** What the mod would report from the client: the open screen, the HUD, the hotbar, the inventory, an open menu's slots and the cursor's stack, and a clear day. No world data, and no chat: chat is not drawn. */
	screenState(): ScreenState {
		const base = initialScreen();
		const menu = MENUS[this.screen];
		const inGame = this.screen === "game";
		const own = (["hotbar", "inventory", "armor", "offhand"] as const).flatMap((group) => range(group === "inventory" ? 27 : group === "hotbar" ? 9 : group === "armor" ? 4 : 1, group));

		return {
			...base,
			kind: this.screen,
			title: menu?.title ?? (this.screen === "death" ? "You died!" : null),
			hud: { ...FULL_HUD, health: Math.max(0, this.health), hunger: this.hunger, air: this.air },
			hotbar: inGame
				? {
						selected: this.selected,
						slots: range(9, "hotbar").map((place) => {
							const stack = this.stackAt(place);

							return stack === null ? null : { ...stack, durability: null };
						}),
					}
				: null,
			effects: inGame ? [] : null,
			inventory: own.flatMap((place) => {
				const item = this.stackAt(place);

				return item === null ? [] : [{ ...place, item }];
			}),
			sky: inGame ? "day" : null,
			weather: inGame ? "clear" : null,
			slots: (menu?.places ?? []).map((place, slot) => {
				const item = this.stackAt(place);

				return { slot, place, item: item?.name ?? null, count: item?.count ?? 0, tooltip: item?.name ?? null };
			}),
			carried: menu === undefined || this.carried === null ? null : { item: this.carried.name, count: this.carried.count },
		};
	}

	step(dtMs: number, nowMs: number, held: ReadonlySet<BridgeKey>): void {
		for (let next = this.script[this.fired]; next !== undefined && next.at <= nowMs; next = this.script[this.fired]) {
			this.fired += 1;
			this.fire(next);
		}

		if (this.dyingMs > 0) {
			this.dyingMs -= dtMs;
			this.health = Math.max(2, MAX_HEALTH - Math.round(((DYING_MS - this.dyingMs) / DYING_MS) * 18));

			if (this.dyingMs <= 0) {
				this.dyingMs = 0;
				this.screen = "death";
				this.systemMessages.push("lamo was slain by a zombie");
				this.items.clear();
				this.health = 0;
				this.deadMs = 0;
			}

			return;
		}

		if (this.screen === "death") {
			this.deadMs += dtMs;

			if (this.autoRespawnMs !== null && this.deadMs >= this.autoRespawnMs) this.respawn();

			return;
		}

		if (this.screen !== "game") {
			this.velocity = { along: 0, aside: 0 };

			return;
		}

		const keep = SLIDE_KEEP_PER_TICK ** (dtMs / 50);

		const speed = (plus: BridgeKey, minus: BridgeKey, now: number): number => {
			const pressed = (held.has(plus) ? 1 : 0) - (held.has(minus) ? 1 : 0);

			if (pressed !== 0) return pressed * WALK_PER_MS;

			return Math.abs(now * keep) < REST_PER_MS ? 0 : now * keep;
		};

		this.velocity = { along: speed("forward", "back", this.velocity.along), aside: speed("right", "left", this.velocity.aside) };
		const walked = this.velocity.along * dtMs;
		const aside = this.velocity.aside * dtMs;
		this.travelled += Math.abs(walked);
		const yaw = (this.yaw * Math.PI) / 180;

		if (!this.boxedIn) this.moveFeet(this.feet.x - Math.sin(yaw) * walked - Math.cos(yaw) * aside, this.feet.z + Math.cos(yaw) * walked - Math.sin(yaw) * aside);

		if (this.grove !== null) {
			if (held.has("attack")) {
				const target = this.crosshair();

				this.swungAt.add(target.kind === "target" ? target.name : "nothing");
			}

			this.digGrove(dtMs, held.has("attack"));
			this.attackMobs(dtMs, held.has("attack"));
			this.pickUp();
			this.eat(dtMs, held.has("use"));

			return;
		}

		if (this.target === "owner") this.distance = Math.max(0.5, this.distance + OWNER_DRIFT_PER_MS * dtMs - walked);
		else if (this.target === "tree") this.distance = Math.max(0, this.distance - walked);
		const near = this.target === "tree" && this.distance <= NEAR_BLOCKS;

		if (near && held.has("attack")) {
			this.chopMs += dtMs;

			if (this.chopMs >= CHOP_MS) {
				this.give({ name: "oak_log", count: 1 });
				this.chopMs = 0;
				this.treeNo += 1;
				this.distance = TREE_DISTANCES[this.treeNo % TREE_DISTANCES.length] ?? 12;
			}
		} else this.chopMs = 0;
		this.eat(dtMs, held.has("use"));
	}

	/** Hits the mob the crosshair is on, within `MOB_REACH`, once each `MOB_HIT_MS` of attack held; an attack on anything else lands on no mob. */
	private attackMobs(dtMs: number, attacking: boolean): void {
		const hit = this.mobRay();
		const block = this.ray();

		if (!attacking || hit === null || hit.along > MOB_REACH || (block !== null && block.along < hit.along)) {
			this.mobMs = 0;

			return;
		}

		this.mobMs += dtMs;

		if (this.mobMs < MOB_HIT_MS) return;
		this.mobMs = 0;
		hit.mob.hits += 1;
	}

	/** Moves the feet to (`x`, `z`) unless a column of the grove is in the way along that axis, which stops them there. */
	private moveFeet(x: number, z: number): void {
		const blocked = (px: number, pz: number): boolean => (this.grove ?? []).some((block) => Math.abs(px - block.x) < SOLID && Math.abs(pz - block.z) < SOLID);
		const nx = blocked(x, this.feet.z) ? this.feet.x : x;
		const nz = blocked(nx, z) ? this.feet.z : z;

		this.feet = { x: nx, y: this.feet.y, z: nz };
	}

	/** Breaks the block the crosshair is on, within reach, after `CHOP_MS` of attack held on the same column: it loses its top block, which drops at its foot. */
	private digGrove(dtMs: number, attacking: boolean): void {
		const hit = this.ray();

		if (!attacking || hit === null || hit.reach > REACH || hit.block !== this.chopped || hit.level !== this.level) this.chopMs = 0;
		this.chopped = attacking && hit !== null && hit.reach <= REACH ? hit.block : null;
		this.level = hit?.level ?? 0;

		if (this.chopped === null) return;
		this.chopMs += dtMs;

		if (this.chopMs < breakMs(this.chopped.name)) return;
		this.chopMs = 0;
		const column = this.chopped;

		column.broken = [...(column.broken ?? []), this.level];
		this.drops.push({ name: column.name.endsWith("_leaves") ? "stick" : column.name, x: column.x, z: column.z });

		if (column.broken.length === levelsOf(column).length) this.grove = (this.grove ?? []).filter((block) => block !== column);
		this.chopped = null;
	}

	/** Gives the player each drop within a block of the feet. */
	private pickUp(): void {
		for (const drop of this.drops.toReversed()) {
			if (Math.hypot(drop.x - this.feet.x, drop.z - this.feet.z) > PICKUP_BLOCKS) continue;
			this.give({ name: drop.name, count: 1 });
			this.drops.splice(this.drops.indexOf(drop), 1);
		}
	}

	/** Eats the selected food while use is held and the player is hungry: after `EAT_MS` one leaves the stack and hunger comes back. */
	private eat(dtMs: number, using: boolean): void {
		const place = { group: "hotbar", index: this.selected } as const;
		const food = this.stackAt(place);
		const gives = food === null ? undefined : FOODS.get(food.name);

		if (!using || food === null || gives === undefined || this.hunger >= MAX_HEALTH) {
			this.eatMs = 0;

			return;
		}

		this.eatMs += dtMs;

		if (this.eatMs < EAT_MS) return;
		this.eatMs = 0;
		this.hunger = Math.min(MAX_HEALTH, this.hunger + gives);
		this.put(place, food.count > 1 ? { name: food.name, count: food.count - 1 } : null);
	}

	/** The system messages that arrived in the game's chat since the last call, oldest first. */
	takeSystemMessages(): string[] {
		return this.systemMessages.splice(0);
	}

	private fire(event: WorldEvent): void {
		if (event.kind === "die") {
			this.dyingMs = DYING_MS;
			this.deaths.push(event.at);
		} else if (event.kind === "owner-appears") {
			this.target = "owner";
			this.distance = 6;
		} else {
			this.target = "tree";
			this.distance = TREE_DISTANCES[this.treeNo % TREE_DISTANCES.length] ?? 12;
		}
	}

	private respawn(): void {
		this.screen = "game";
		this.health = MAX_HEALTH;
		this.scene += 1;
		this.treeNo += 2;
		this.target = "tree";
		this.distance = TREE_DISTANCES[this.treeNo % TREE_DISTANCES.length] ?? 12;
	}

	tap(key: TapKey): void {
		this.taps.push(key);

		if (key === "respawn" && this.screen === "death") this.respawn();
		else if (key === "inventory" && this.screen === "game") this.screen = "inventory";
		else if (key === "close_screen" && this.screen !== "game" && this.screen !== "death") this.screen = "game";
		else if (key.startsWith("hotbar-") && this.screen === "game") this.selected = Number(key.slice("hotbar-".length)) - 1;
	}

	/** Whether the open screen takes a click, as the mod does: the death screen takes none, every screen the simulator has otherwise. */
	takesClick(): boolean {
		return this.screen !== "death";
	}

	/** Clicks the open menu as the game does: a left click picks up, places, merges or swaps the whole stack, a right click picks up half or places one, shift moves the stack across, and the result slot crafts. */
	click(click: World["clicks"][number]): void {
		this.clicks.push(click);
		const place = click.at.slot === undefined ? undefined : MENUS[this.screen]?.places[click.at.slot];

		if (place === undefined) return;

		if (place.group === "result") this.takeResult(click.modifier === "shift");
		else if (click.modifier === "shift") this.quickMove(place);
		else if (click.button === "left") this.leftClick(place);
		else this.rightClick(place);
	}

	private leftClick(place: Place): void {
		const there = this.stackAt(place);
		const carried = this.carried;

		if (carried !== null && there !== null && carried.name === there.name) {
			const moved = Math.min(carried.count, MAX_STACK - there.count);

			this.put(place, { name: there.name, count: there.count + moved });
			this.carried = carried.count === moved ? null : { name: carried.name, count: carried.count - moved };
		} else {
			this.put(place, carried);
			this.carried = there;
		}
	}

	private rightClick(place: Place): void {
		const there = this.stackAt(place);
		const carried = this.carried;

		if (carried === null) {
			if (there === null) return;
			const half = Math.ceil(there.count / 2);

			this.carried = { name: there.name, count: half };
			this.put(place, there.count === half ? null : { name: there.name, count: there.count - half });
		} else if (there === null || (there.name === carried.name && there.count < MAX_STACK)) {
			this.put(place, { name: carried.name, count: (there?.count ?? 0) + 1 });
			this.carried = carried.count === 1 ? null : { name: carried.name, count: carried.count - 1 };
		} else if (there.name !== carried.name) this.leftClick(place);
	}

	/** Shift-click: the hotbar's stack goes to the inventory, the inventory's to the hotbar, and any other to the inventory, then the hotbar. */
	private quickMove(place: Place): void {
		const there = this.stackAt(place);

		if (there === null) return;
		this.put(place, null);
		this.give(there, place.group === "inventory" ? ["hotbar"] : place.group === "hotbar" ? ["inventory"] : ["inventory", "hotbar"]);
	}

	/** Takes what the grid makes onto the cursor, or with shift into the hotbar and inventory as often as the grid allows, using one of each grid stack each time. */
	private takeResult(shift: boolean): void {
		for (let made = this.stackAt({ group: "result", index: 0 }); made !== null; made = shift ? this.stackAt({ group: "result", index: 0 }) : null) {
			const carried = this.carried;

			if (!shift && carried !== null && (carried.name !== made.name || carried.count + made.count > MAX_STACK)) return;

			if (shift) this.give(made);
			else this.carried = { name: made.name, count: (carried?.count ?? 0) + made.count };
			this.grid = this.grid.map((stack) => (stack === null || stack.count === 1 ? null : { name: stack.name, count: stack.count - 1 }));
		}
	}

	/** Turns the camera as the game does, clamping pitch at straight up and down, and answers the turn it made. */
	look(nowMs: number, turn: Turn): Turn {
		this.looks.push(nowMs);
		this.yaw += turn.yaw;
		const from = this.pitch;
		this.pitch = Math.min(90, Math.max(-90, from + turn.pitch));

		return { yaw: turn.yaw, pitch: this.pitch - from };
	}

	/** Turns to `target` as the mod does at the tick it applies an aim: yaw the shorter way round, pitch clamped. */
	aim(nowMs: number, target: Camera): Turn {
		return this.look(nowMs, { yaw: ((((target.yaw - this.yaw + 180) % 360) + 360) % 360) - 180, pitch: Math.min(90, Math.max(-90, target.pitch)) - this.pitch });
	}
}
