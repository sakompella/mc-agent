import type { Crosshair } from "../../src/bridge/crosshair.ts";
import type { TapKey } from "../../src/bridge/domain.ts";
import type { Camera, InBlock } from "../../../mcsdk/src/public.ts";
import type { BridgeInput, BridgeKey, Turn } from "../../src/bridge/port.ts";
import { FULL_HUD, initialScreen, type ScreenKind, type ScreenState, type SlotGroup, type SlotState } from "../../src/bridge/screen.ts";
import type { Rendered } from "./render.ts";

/** Things that happen to the agent whatever it does. Times are ms from the start of the world. */
export type WorldEvent = { at: number; kind: "die" | "owner-appears" | "owner-leaves" };

const range = (n: number, group: SlotGroup) => Array.from({ length: n }, (_, index) => ({ group, index }));

/** The player's own menu as the game lays it out: the result, the 2x2 grid, the armor from the head down, the inventory, the hotbar and the off hand. Wood goes to the first hotbar slot. */
const PLAYER_MENU: readonly NonNullable<SlotState["place"]>[] = [
	...range(1, "result"),
	...range(4, "crafting"),
	...range(4, "armor").reverse(),
	...range(27, "inventory"),
	...range(9, "hotbar"),
	...range(1, "offhand"),
];

const TREE_DISTANCES = [12, 9, 15, 8, 11];

const WALK_PER_MS = 0.0043;

/** What part of its speed a player keeps from one 50 ms tick to the next on the ground without a key held, the game's friction of 0.6 times 0.91. */
const SLIDE_KEEP_PER_TICK = 0.546;

/** The speed under which the game stops a player: 0.003 blocks a tick. */
const REST_PER_MS = 0.003 / 50;

const OWNER_DRIFT_PER_MS = 0.003;

const NEAR_BLOCKS = 1.5;

const CHOP_MS = 1600;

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
	wood = 0;
	health = MAX_HEALTH;
	/** The HUD's air, null while it is not shown. */
	air: number | null = null;
	target: Rendered["target"] = "tree";
	distance = TREE_DISTANCES[0] ?? 12;
	private treeNo = 0;
	private chopMs = 0;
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
	/** How fast the feet move along the camera's facing and to its right, in blocks a millisecond: a held key sets it, and without one it slides to rest. */
	private velocity = { along: 0, aside: 0 };

	constructor(
		private readonly script: readonly WorldEvent[] = [],
		private readonly options: WorldOptions = {},
	) {}

	get screen(): ScreenKind {
		return this.shown;
	}

	set screen(kind: ScreenKind) {
		if (kind !== this.shown) this.screenId += 1;
		this.shown = kind;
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

	/** What the crosshair meets: the tree's log once it is near enough to chop, and nothing before. */
	crosshair(): Crosshair {
		return this.target === "tree" && this.distance <= NEAR_BLOCKS ? { kind: "target", name: "Oak Log", blocks: 1, inReach: true } : { kind: "nothing" };
	}

	/** Where the feet are within their block, as the mod reports it: each coordinate mod 1, to a hundredth. */
	inBlock(): InBlock {
		const part = (blocks: number): number => (((Math.round(blocks * 100) % 100) + 100) % 100) / 100;

		return { x: part(this.feet.x), y: part(this.feet.y), z: part(this.feet.z) };
	}

	/** What the mod would report from the client: the open screen, the HUD, the hotbar and the inventory, with the wood in its first slot, and a clear day. No world data, and no chat: chat is not drawn. */
	screenState(): ScreenState {
		const base = initialScreen();
		const open = this.screen === "inventory";

		return {
			...base,
			kind: this.screen,
			title: open ? "Inventory" : this.screen === "death" ? "You died!" : null,
			hud: { ...FULL_HUD, health: Math.max(0, this.health), air: this.air },
			hotbar: this.screen === "game" ? { selected: 0, slots: [this.wood > 0 ? { name: "Oak Log", count: this.wood } : null, ...Array.from({ length: 8 }, () => null)] } : null,
			effects: this.screen === "game" ? [] : null,
			inventory: this.wood > 0 ? [{ group: "hotbar", index: 0, item: { name: "Oak Log", count: this.wood } }] : [],
			sky: this.screen === "game" ? "day" : null,
			weather: this.screen === "game" ? "clear" : null,
			slots: open
				? PLAYER_MENU.map((place, slot) =>
						place.group === "hotbar" && place.index === 0 && this.wood > 0
							? { slot, place, item: "Oak Log", count: this.wood, tooltip: "Oak Log" }
							: { slot, place, item: null, count: 0, tooltip: null },
					)
				: [],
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
				this.wood = 0;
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

		if (this.options.boxedIn !== true) this.feet = { x: this.feet.x - Math.sin(yaw) * walked - Math.cos(yaw) * aside, y: this.feet.y, z: this.feet.z + Math.cos(yaw) * walked - Math.sin(yaw) * aside };

		if (this.target === "owner") this.distance = Math.max(0.5, this.distance + OWNER_DRIFT_PER_MS * dtMs - walked);
		else if (this.target === "tree") this.distance = Math.max(0, this.distance - walked);
		const near = this.target === "tree" && this.distance <= NEAR_BLOCKS;

		if (near && held.has("attack")) {
			this.chopMs += dtMs;

			if (this.chopMs >= CHOP_MS) {
				this.wood += 1;
				this.chopMs = 0;
				this.treeNo += 1;
				this.distance = TREE_DISTANCES[this.treeNo % TREE_DISTANCES.length] ?? 12;
			}
		} else this.chopMs = 0;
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
		else if (key === "close_screen" && this.screen === "inventory") this.screen = "game";
	}

	/** Whether the open screen takes a click, as the mod does: the death screen takes none, every screen the simulator has otherwise. */
	takesClick(): boolean {
		return this.screen !== "death";
	}

	click(click: World["clicks"][number]): void {
		this.clicks.push(click);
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
