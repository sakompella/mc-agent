import type { Crosshair } from "../../src/bridge/crosshair.ts";
import type { TapKey } from "../../src/bridge/domain.ts";
import type { Around, Camera, Coordinates, HeightGrid, InBlock, VisibleSurface } from "../../../mcsdk/src/public.ts";
import type { BridgeInput, BridgeKey, Turn } from "../../src/bridge/port.ts";
import { type ScreenKind, type ScreenState, type SlotGroup } from "../../src/bridge/screen.ts";
import type { Rendered } from "./render.ts";
import { clickMenu, screenStateOf, craftedFrom, MAX_STACK, MENUS, type Place, placeKey, range, type Stack } from "./world-screen.ts";
import { aroundOf, groveCrosshairOf, heightGridOf, MOB_REACH, REACH, levelsOf, mobRayOf, rayOf, type Sight, visibleSurfacesOf } from "./world-sight.ts";

/** Things that happen to the agent whatever it does. Times are ms from the start of the world. */
export type WorldEvent = { at: number; kind: "die" | "owner-appears" | "owner-leaves" };

/** How much hunger each food the simulator knows gives back. */
const FOODS = new Map([
	["bread", 5],
	["apple", 4],
]);

const EAT_MS = 1600;

const TREE_DISTANCES = [12, 9, 15, 8, 11];

const WALK_PER_MS = 0.0043;

/** What part of its speed a player keeps from one 50 ms tick to the next on the ground without a key held, the game's friction of 0.6 times 0.91. */
const SLIDE_KEEP_PER_TICK = 0.546;

/** The speed under which the game stops a player: 0.003 blocks a tick. */
const REST_PER_MS = 0.003 / 50;

const OWNER_DRIFT_PER_MS = 0.003;

const NEAR_BLOCKS = 1.5;

/** How far a drop is picked up from: the game's. */
const PICKUP_BLOCKS = 1.3;

/** Half the width of a block and of the player together: the feet cannot come nearer than this to a block's centre along an axis. */
const SOLID = 0.8;

/** A column of `height` blocks of `name` standing on the ground with its centre at (`x`, `z`): east and south in the same blocks as the feet. Breaking one takes out the block the crosshair is on (its height level, in `broken`), and the rest stay where they are. A `barrier` stops the feet like a block but is neither seen nor met by the crosshair, as water or a drop does. */
export type GroveBlock = { name: string; x: number; z: number; height: number; barrier?: true; broken?: number[]; floor?: number };

/** A mob standing at (`x`, `z`) on the ground, 1.8 blocks tall. An attack lands on it only while the crosshair is on it within 3 blocks, once in `MOB_HIT_MS`; `hits` counts them. */
export type Mob = { kind: string; x: number; z: number; hits: number };

/** How long an attack held on a mob takes to land. */
const MOB_HIT_MS = 500;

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
	/** How often the block under the crosshair became another one, as the mod counts it; undefined as an older mod, which does not say. */
	targetChanges?: number;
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

	stackAt(place: Place): Stack | null {
		if (place.group === "crafting") return this.grid[place.index] ?? null;

		if (place.group === "result") return craftedFrom(this.grid, MENUS[this.screen]?.grid ?? 1);

		return this.items.get(placeKey(place)) ?? null;
	}

	put(place: Place, stack: Stack | null): void {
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

	/** Where the feet are and the camera points, and the grove and mobs around, for the camera's reads. */
	private get sight(): Sight {
		return { grove: this.grove, mobs: this.mobs, feet: this.feet, yaw: this.yaw, pitch: this.pitch };
	}

	/** The height grid the mod reports (`heightGridOf`). */
	heightGrid(): HeightGrid {
		return heightGridOf(this.sight);
	}

	/** What is in sight in every direction as the mod's around read gives it (`aroundOf`). */
	around(): Around {
		return aroundOf(this.sight);
	}

	/** The columns in view as the mod's surfaces read gives them (`visibleSurfacesOf`). */
	visibleSurfaces(frame: { width: number; height: number }): VisibleSurface[] {
		return visibleSurfacesOf(this.sight, frame);
	}

	/** What the crosshair meets: the tree's log once it is near enough to chop, and nothing before; in a grove, the column the camera's ray passes through. */
	crosshair(): Crosshair {
		if (this.grove !== null) return groveCrosshairOf(this.sight);

		return this.target === "tree" && this.distance <= NEAR_BLOCKS
			? { kind: "target", name: "oak_log", blocks: this.crosshairBlocks, inReach: true, targetChanges: this.targetChanges }
			: { kind: "nothing" };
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
		return screenStateOf(this);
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
		const hit = mobRayOf(this.sight);
		const block = rayOf(this.sight);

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
		const hit = rayOf(this.sight);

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
		clickMenu(this, click);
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
