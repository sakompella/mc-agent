import type { Result } from "better-result";
import type { Ai, Reflex } from "./public-ai.ts";
import type { Bot } from "./public-bot.ts";
import type { BrokerAnswer, BrokerRequest, HeartbeatArgs } from "./public-broker.ts";
import type { Events, HotbarCount, WaitFor } from "./public-events.ts";

/** The bridge's name for one input the SDK sent: a move, a look, a chat line or a stop. */
export type CommandId = string;

/** A turn of the camera in degrees, a delta from where it points: positive yaw turns right, positive pitch looks down. `look` takes one; `look` and `aim` answer with the one they made. */
export type Turn = { yaw: number; pitch: number };

/**
 * How far the player's feet moved, in blocks to a tenth, along the world's axes: `dx` east, `dy` up, `dz` south (a camera yaw of 0 faces south,
 * 90 west). The slide to a stop after the release is in it; movement outside a hold, such as a fall of more than a second after it, is in no displacement, and `Observation.inBlock` corrects that.
 */
export type Displacement = { dx: number; dy: number; dz: number };

/**
 * The input went out and the game client applied it. `appliedAt` is in milliseconds on the broker's clock, for ordering only. `ended` says how a move's hold ended.
 * `turn` is the turn a look or an aim made, to a hundredth of a degree: less than a look asked when the camera stopped at straight up or down. It is absent when the client's mod is too old to report it.
 */
export type Applied = { command: CommandId; appliedAt: number; ended?: "duration" | "replaced" | "stopped"; turn?: Turn };

/**
 * How far a move or a held button moved the player, from the client tick that applied it until the player was at rest after its keys were released,
 * or until the next move or held button started, which then counts the rest of the slide. `moved` is absent when the client did not report it.
 * `blocked` is on a `move` that held a forward, back or strafe key for its whole duration (`ended` is `duration`) and has `moved`: true when the feet's horizontal displacement was under 0.1 block, so the player did not move.
 */
export type Settled = { moved?: Displacement; blocked?: boolean };

/** A move or a held button as it resolves at its keys' release: what `Applied` says, and `settled`, which resolves once the player is at rest. `settled` never rejects. */
export type Held = Applied & { readonly settled: Promise<Outcome<Settled>> };

/**
 * A helper read of the mod. A run's spec chooses them; `heightGrid`, `crosshair` and `entities` are on unless it turns them off, `visibleSurfaces`,
 * `itemNames`, `screenCues` and `subtitles` only when it names them. `itemNames` adds the item name to the dropped items of `entities`; observe returns no names without it.
 * `coordinates` is on only when the spec's `agent.coordinates` is: it gives `Observation.coordinates`.
 * `around` is on only when the spec's `agent.sight` is `"around"`: it gives `Observation.around`, what is in sight in every direction (ADR-0052, relaxed sight).
 */
export type HelperRead = "heightGrid" | "crosshair" | "entities" | "visibleSurfaces" | "itemNames" | "screenCues" | "subtitles" | "coordinates" | "around";

/**
 * Why the client refused an input as `Busy`: its deadline passed before the client could apply it (`expired`), the client cannot take the input (`unsupported`), or the client cannot take
 * input for a moment, as when it restarted since the frame the input was chosen on or the broker's clock against it is not measured well enough (`unready`). A `Busy` for a rate limit, or
 * for input that reached the client out of order, has none.
 */
export type BusyReason = "expired" | "unsupported" | "unready";

export type PlumbingError =
	| { kind: "BadArgument"; phase: "validation"; field: string; message: string }
	| { kind: "ReadOff"; phase: "validation"; read: HelperRead; message: string }
	| { kind: "NoControl"; phase: "ownership"; message: string }
	| { kind: "Preempted"; phase: "ownership"; by: string; at: string; message: string }
	| { kind: "StaleCommand"; phase: "ownership" }
	| { kind: "StaleScreen"; phase: "application" }
	| { kind: "ScreenNotClickable"; phase: "application" }
	| { kind: "Busy"; phase: "dispatch"; reason?: BusyReason }
	| { kind: "ClientGone"; phase: "dispatch" }
	| { kind: "ApplicationUnknown"; phase: "application"; command: CommandId }
	| { kind: "Cancelled"; phase: "ownership"; reason: "preempted" | "control-lost" };

/** What every plumbing call resolves to: a better-result `Result`. An expected failure is an `Err`, never an exception. */
export type Outcome<T> = Result<T, PlumbingError>;

/** -1, 0 or 1: back, none or forward; left, none or right. */
export type Axis = -1 | 0 | 1;

export type Gait = "walk" | "sprint" | "sneak";

/** Keys held for `durationMs` (1 to 30 000). A newer move replaces a running one. Sprint needs `forward` 1. */
export type MoveArgs = { forward: Axis; strafe: Axis; gait?: Gait; jump?: boolean; durationMs: number };

/** A delta to turn the camera by, from where it points now: `look({ yaw: 90, pitch: 0 })` turns a quarter turn right. Yaw -180 to 180 (positive turns right), pitch -90 to 90 (positive looks down). To face an absolute direction, use `aim`. */
export type LookArgs = Turn;

/** The absolute direction `aim` points the camera, as `Observation.camera` gives it: `aim({ yaw: 90, pitch: 0 })` faces west. Pitch -90 (straight up) to 90 (straight down); yaw is any finite angle, wrapped to -180 up to but not including 180 (0 faces south, 90 west). */
export type AimArgs = Camera;

/** `pixels: true` adds the frame's decoded `pixels` to the observation; a run with frames off refuses it. `pixels: false` leaves out `png` too, so the client encodes no image: the cheap observation for code that reads only text. */
export type ObserveArgs = { reads?: HelperRead[]; pixels?: boolean };

/** A frame's pixels: `rgba` holds 4 bytes per pixel (red, green, blue, alpha), row by row from the top left, so pixel (x, y) starts at byte `4 * (y * width + x)`. */
export type Pixels = { width: number; height: number; rgba: Uint8Array };

/** What `observe(args)` resolves to: an `Observation`, with `pixels` when `args` asked for them. */
export type ObservationFor<A extends ObserveArgs> = A extends { pixels: true } ? Observation & { pixels: Pixels } : Observation;

/** What a program does when another program has taken control from it: `"throw"` (the default) ends the program with an error at its next game action, `"return"` hands it the `Preempted` error as an `Err`. */
export type TakeControlOptions = { onPreempted?: "throw" | "return" };

/** Whether this execution holds control, and so may send game input. An execution takes control with `takeControl()`; another can take it at any time. */
export type ControlStatus = { held: boolean };

export type ScreenKind = "game" | "inventory" | "container" | "crafting" | "chat" | "death" | "disconnect" | "menu" | "other";

/**
 * Why a bot call failed, as a closed set: `bad_argument` (the call's arguments), `read_off` (a read the run has off), `no_control`, `preempted`, `stale` (the control or the screen the call used was replaced),
 * `not_clickable`, `busy`, `timeout` (the client did not apply the input in time), `unsupported`, `client_gone`, `unknown_outcome` (the input may or may not have been applied), `cancellation`,
 * `missing_item`, `aborted` (the call's `signal` was already aborted, so nothing was sent), `wrong_screen`, `not_found` (nothing to act on) and `out_of_reach`.
 */
export const FAILURE_CODES = [
	"bad_argument",
	"read_off",
	"no_control",
	"preempted",
	"stale",
	"not_clickable",
	"busy",
	"timeout",
	"unsupported",
	"client_gone",
	"unknown_outcome",
	"cancellation",
	"missing_item",
	"aborted",
	"wrong_screen",
	"not_found",
	"out_of_reach",
] as const;

export type FailureCode = (typeof FAILURE_CODES)[number];

/** What a bot error says beside its `kind`: a `code` from the closed set, and a `hint` that says what to call next. */
export type Failure = { code: FailureCode; hint: string };

/** The HUD as drawn. `air` is there only while bubbles are drawn (underwater or below full air), and `hunger` is not there on a mount, whose hearts the game draws in its place. */
export type Hud = { health: number; hunger?: number; armor: number; air?: number; xpLevel: number };

/** A part of an open menu, named the same in every menu: the player's `hotbar` (0 to 8), the rest of the `inventory` (0 to 26, row by row), `armor` (0 feet to 3 head) and `offhand`, a `crafting` grid (row by row), a `result` slot, and any other `container` (a chest, a furnace), each counted in its own order. */
export type SlotGroup = "hotbar" | "inventory" | "armor" | "offhand" | "crafting" | "result" | "container";

/** What a stack shows: its game id without the `minecraft:` namespace (e.g. "oak_log"), and its size. */
export type Stack = { name: string; count: number };

/** A hotbar stack as drawn: its name as displayed (as in `slots`), its size and, while the item's durability bar is drawn, how full the bar is, from 0 to 1 in its 13 steps. */
export type HotbarStack = Stack & { durability?: number };

/** The hotbar as drawn: its nine slots left to right, each a stack or `null` when empty (a place in a row, not a field), and the `selected` one, 0 to 8. */
export type Hotbar = { slots: readonly (HotbarStack | null)[]; selected: number };

/** One visible slot of the open menu: its group, its index in the group, and its stack, which is absent when the slot is empty. */
export type Slot = { group: SlotGroup; index: number; item?: Stack };

/**
 * One block column near the feet: `ground` is the height of what the feet would stand on there, from the feet, in the height grid's text (`0`, `+1`, `-3.5`; `<=-8?` when
 * the column holds no ground that deep), and `fluid` the first fluid in the column (`water` or `lava`), absent when it has none.
 */
export type NearCell = { ground: string; fluid?: string };

/**
 * The ground under the feet (`here`) and, in each of the four ways the move keys walk (the camera's yaw, behind it, to its left and to its right), the columns 1, 2 and 3 blocks
 * along it, nearest first, whatever the camera's pitch.
 */
export type Near = { here: NearCell; forward: readonly NearCell[]; back: readonly NearCell[]; left: readonly NearCell[]; right: readonly NearCell[] };

/** The visible ground-height grid, with optional block and fluid names, and the ground near the feet. */
export type HeightGrid = { from?: 0; turn: string; rows: readonly (readonly (string | null)[])[]; names?: readonly (readonly (string | null)[])[]; near?: Near };

/**
 * What the crosshair meets, with whole-block distance only up to twelve blocks, and whether it is within the player's reach (the game's block or entity
 * interaction range, 4.5 and 3 blocks in survival), where the game outlines it and an attack or use lands. `blocks` is absent past twelve blocks, and `inReach` where the mod does not say.
 */
export type Crosshair = { kind: "nothing" } | { kind: "target"; name: string; blocks?: number; inReach?: boolean };

/**
 * A visible entity's kind and bounding rectangle in whole pixels of the source frame. A dropped item the frame shows near and lit enough carries `item`,
 * its item's game id (`oak_log`), only on a run with the `itemNames` read; never its count or components. `kind` is the entity's game id (`zombie`). `blocks` is its distance in
 * whole blocks, only up to twelve, else absent. Another player carries `name`, its profile name as the game's name tag shows it, within 64 blocks; no other
 * entity has one, whatever its custom name.
 */
export type SeenEntity = { kind: string; box: { left: number; top: number; right: number; bottom: number }; item?: string; blocks?: number; name?: string };

/**
 * A patch of block or fluid surface in view, from a 32 by 18 grid of samples over the screen that each name the first surface drawn there when it is lit,
 * meshed and big enough to make out: its game id (`grass_block`); the rectangle of the source frame, in whole pixels, that the cells naming it span; how many of the
 * 576 cells named it (the box can hold cells that did not); the camera turn that puts its middle sample under the crosshair; and that sample's distance in
 * whole blocks only up to twelve, else absent. Never coordinates. Unnamed cells (sky, entities, masked by the HUD or hand, dark, too far) split patches.
 */
export type VisibleSurface = { name: string; box: { left: number; top: number; right: number; bottom: number }; cells: number; turn: Turn; blocks?: number };

/** Which way something is from the camera, in eight sectors of 45 degrees, the turn to it (`Turn.yaw`, positive right) being within 22.5 degrees of: 0 `ahead`, 45 `ahead-right`, 90 `right`, 135 `behind-right`, 180 `behind`, and left the same. */
export type Heading = "ahead" | "ahead-right" | "right" | "behind-right" | "behind" | "behind-left" | "left" | "ahead-left";

/**
 * Where something in sight is from the eye: `blocks` is its distance in blocks to a tenth, `turn` the camera turn (as `VisibleSurface.turn`: positive yaw right, positive pitch down) that puts the
 * crosshair on the place seen, `heading` which way that is from the camera, `vertical` `up` or `down` when the pitch of the turn is over 30 degrees, and `at` where it is from the run's world spawn
 * (a block's own coordinates, an entity's feet to a tenth), only in a run with the `coordinates` read.
 */
export type AroundSpot = { blocks: number; turn: Turn; heading: Heading; vertical?: "up" | "down"; at?: Coordinates };

/** A block or fluid in sight, by its game id (`iron_ore`). */
export type AroundBlock = AroundSpot & { name: string };

/** An entity in sight: its type's game id (`zombie`), another player's profile name, a dropped item's item id. */
export type AroundEntity = AroundSpot & { kind: string; name?: string; item?: string };

/**
 * What a player could see within 48 blocks with no field of view: the blocks and entities in every direction that have a line of sight from the eyes, through the shapes the game draws and
 * lit enough to make out. Nearest first; at most 3 places of one block id (at least 3 blocks apart) and 64 ids, at most 4 of one entity kind and 16 kinds. Only in a run whose spec has
 * `agent.sight: "around"` (ADR-0052, which relaxes ADR-0030's rule for such runs). It says where things are, so the agent can turn to them. It never lets an input act on them: an attack, a break or a use
 * lands only on what the crosshair meets.
 */
export type Around = { blocks: readonly AroundBlock[]; entities: readonly AroundEntity[] };

/** A full-screen effect the frame draws over the world: the fire, the water, powder snow's frost, the block a camera is inside, or a portal. */
export type ScreenOverlay = "fire" | "water" | "powderSnow" | "inWall" | "portal";

/**
 * The action cues the frame draws, each absent (`overlays` empty) while it is not drawn, and never a count the screen does not show. `crack` is the stage, 0 to 9,
 * of the crack overlay on the block under the crosshair. `attack` is how full the attack indicator's bar is, in eighths from 0 to 8, where the game draws it: at the
 * crosshair or beside the hotbar, by the options. `overlays` are the full-screen effects in view (powder snow's frost only from a tenth of full). `furnace` is the
 * flame (fuel left) and the arrow (smelting done), each in eighths from 1 to 8 and only while drawn, of the furnace screen that is open; no furnace elsewhere
 * shows any. `actionBar`, `title` and `subtitle` are the texts the screen shows, one line of at most 120 characters. An input has not caused what a cue shows:
 * it is only what the frame draws.
 */
export type ScreenCues = {
	crack?: number;
	attack?: { where: "crosshair" | "hotbar"; eighths: number };
	overlays: readonly ScreenOverlay[];
	furnace?: { flame?: number; arrow?: number };
	actionBar?: string;
	title?: string;
	subtitle?: string;
};

/**
 * A caption row as the game's subtitle overlay drew it: the text it showed and the arrow beside it, `left` for `<` and `right` for `>`, absent where the
 * game drew none (a sound ahead of the camera). Never where the sound is, what made it or how far.
 */
export type SubtitleRow = { text: string; cue?: "left" | "right" };

/**
 * Where the camera points, in degrees to a tenth, with the signs of `Turn` and of Minecraft: `pitch` from -90 (straight up) to 90 (straight down),
 * `yaw` from -180 up to but not including 180, 0 facing south, 90 west, -90 east and -180 north.
 */
export type Camera = { pitch: number; yaw: number };

/**
 * Where the player's feet are within their block: each of x, y and z mod 1, to a hundredth, from 0 to 0.99. With the displacements of the
 * moves since, it gives where the player is relative to an earlier observation without rounding drift, while the summed displacements stay
 * within half a block of the truth.
 */
export type InBlock = { x: number; y: number; z: number };

/** A status effect whose icon is drawn: its display name and its level, 1 for I, as the inventory screen names it. */
export type Effect = { name: string; level: number };

/** The time of day as the sky shows it, in four parts: `day`, `dusk` (sunset), `night` and `dawn` (sunrise). */
export type SkyTime = "day" | "dusk" | "night" | "dawn";

/** The weather as the sky shows it. */
export type Weather = "clear" | "rain" | "thunder";

/** A chat line as the chat shows it: `sender` is absent for a line from the server. */
export type ChatLine = { sender?: string; text: string };

/** An entity in view, by where its box sits across the frame and how much of the frame's height it covers: a rough distance, `large` being near. */
export type EntityInView = { kind: string; item?: string; blocks?: number; name?: string; side: "left" | "ahead" | "right"; size: "small" | "medium" | "large" };

/**
 * Where the player's feet are, in blocks to a tenth, from the world spawn the run starts at: `x` and `z` count from it, so the start reads about 0, 0, and `y` is the
 * world's height. Only in a run whose spec has `agent.coordinates`; ADR-0030 keeps the position out of a run otherwise.
 */
export type Coordinates = { x: number; y: number; z: number };

/** A visible surface by where its box sits across and down the frame, how much of the screen it covers, and its distance when it is within twelve blocks. */
export type SurfaceInView = { name: string; side: "left" | "ahead" | "right"; level: "high" | "middle" | "low"; size: "small" | "medium" | "large"; blocks?: number };

/** The nearest of a useful kind in sight in every direction, as the state text names it: a block id or an entity kind, its distance in whole blocks and which way it is. */
export type AroundNear = { name: string; blocks: number; heading: Heading; vertical?: "up" | "down" };

/** What the crosshair meets within the player's reach ([Crosshair]'s `inReach`); `nothing` beyond. */
export type InReach = { kind: "nothing" } | { kind: "target"; name: string; blocks: number };

/**
 * What a player sees on screen, or can see at any moment at no cost, at one frame: the screen, the HUD and status effects, the hotbar, the whole
 * inventory as its screen (key E) shows it, the camera and where the feet are within their block, what the crosshair meets within reach, the
 * entities and block surfaces in view, the ground ahead as `ground`, the action cues the frame draws as `cues`, the sky's time of day and weather, the caption rows the game draws as `subtitles`, and the newest chat
 * lines. Never coordinates, the biome, light levels or anything only the debug screen or the server knows. A field is absent where the client does not report it or
 * the run has its helper read off (`crosshair`, `entities`, `surfaces`, `ground`, `cues`, `subtitles`).
 */
export type FairState = {
	screen?: { kind: ScreenKind; title?: string };
	hud?: Hud;
	effects?: readonly Effect[];
	hotbar?: Hotbar;
	inventory?: readonly Slot[];
	camera?: Camera;
	inBlock?: InBlock;
	coordinates?: Coordinates;
	crosshair?: InReach;
	entities?: readonly EntityInView[];
	surfaces?: readonly SurfaceInView[];
	around?: readonly AroundNear[];
	subtitles?: readonly SubtitleRow[];
	ground?: string;
	cues?: ScreenCues;
	sky?: SkyTime;
	weather?: Weather;
	chat: readonly ChatLine[];
};

/** `core.state()`'s answer: the state, and the few lines of `text` the main conversation gets after each bash result. */
export type StateDump = { state: FairState; text: string };

/**
 * The newest frame and what the client showed with it. `frame` names the frame; `width` and `height` are its size in pixels; `png` is its bytes in base64, absent in a run with frames off,
 * which gives agent code no image of the screen. `camera` is where the frame's
 * camera pointed, absent when the client shows no world or does not report it. `inBlock` is where the player's feet were within their block
 * at the frame, absent when there is no player or the client does not report it.
 * `screen` is absent when the client does not report its screen; its `id` numbers the open screen and changes whenever another one opens, and is absent when the client does not number it. `hud` is absent while the HUD is not shown,
 * and `hotbar` while the hotbar is not drawn (a menu is open, the HUD is hidden, in spectator mode) or the client does not report it.
 * `slots` are the visible slots of an open inventory, container or crafting screen, and `carried` the stack on the mouse cursor there; `[]` and absent elsewhere.
 * `effects` are the status effects whose icons are drawn, absent while the HUD is not shown. `inventory` is the player's own inventory as its screen (key E)
 * shows it at any moment, open or not: the occupied slots of the hotbar, inventory, armor and off hand groups. `sky` and `weather` are what the sky shows,
 * absent while the player cannot see it: a screen covers the world, the Nether, the End, underground or under a roof. Each is absent when the client does not report it.
 */
export type Observation = {
	frame: string;
	width: number;
	height: number;
	png?: string;
	capturedAt: string;
	screen?: { id?: number; kind: ScreenKind; title?: string };
	hud?: Hud;
	hotbar?: Hotbar;
	slots: Slot[];
	carried?: Stack;
	camera?: Camera;
	inBlock?: InBlock;
	/** The player's feet from the run's world spawn; absent in a run without the `coordinates` read, and with no player. */
	coordinates?: Coordinates;
	effects?: readonly Effect[];
	inventory?: readonly Slot[];
	sky?: SkyTime;
	weather?: Weather;
	heightGrid?: HeightGrid;
	crosshair?: Crosshair;
	entities?: readonly SeenEntity[];
	visibleSurfaces?: readonly VisibleSurface[];
	around?: Around;
	screenCues?: ScreenCues;
	/** The caption rows the game drew at the newest poll of the client, at most a quarter second before the call; `[]` when it drew none. Only in a run whose spec names `subtitles`. */
	subtitles?: readonly SubtitleRow[];
};

/** A value as the frame before an input showed it and as the frame that shows the input does. */
export type Change<T> = { from: T; to: T };

/** The change of something that may be absent in either frame: `from` or `to` is absent where it was not there. */
export type Presence<T> = { from?: T; to?: T };

/** How full the durability bar of `item` in hotbar `slot` was drawn, from 0 to 1; `from` or `to` is absent where no bar was drawn. */
export type DurabilityChange = { slot: number; item: string } & Presence<number>;

/** A stack of the open menu that changed, by its group and index; `from` or `to` is absent where the slot was empty. */
export type SlotChange = { group: SlotGroup; index: number } & Presence<Stack>;

/**
 * What a player sees change between the frame before an input and the frame that shows it. The single changes (`health`, `hunger`, `armor`, `air`, `xpLevel`,
 * `selected`, `screen`, `carried`, `crosshair`) are `{ from, to }`, absent when the value did not change or a frame before or after does not show it; the lists are always there, `[]` then:
 * `hotbar` and `durability` (a bar of an item that stayed in its slot) while the hotbar is drawn in both, the HUD's values while it is shown in both, `screen` when another screen opened
 * (its kind and title, `from` or `to` absent when the client did not report it), `slots` and `carried` while the same menu is open in both, `inventory` the player's own slots
 * (`Observation.inventory`, an empty slot being absent there), and `crosshair` when the run has that read on.
 */
export type Changed = {
	health?: Change<number>;
	hunger?: Change<number>;
	armor?: Change<number>;
	air?: Presence<number>;
	xpLevel?: Change<number>;
	hotbar: HotbarCount[];
	durability: DurabilityChange[];
	selected?: Change<number>;
	screen?: Presence<{ kind: ScreenKind; title?: string }>;
	slots: SlotChange[];
	carried?: Presence<Stack>;
	inventory: SlotChange[];
	crosshair?: Change<Crosshair>;
};

/**
 * What a bot action's `after` resolves to: the id of the frame that shows the input, what that frame shows a player, and what changed since the frame before the input.
 * `state.chat` is empty: chat is in the events.
 */
export type After = { frame: string; state: FairState; changed: Changed };

/** A mouse button of the game: `attack` (left) or `use` (right). */
export type Button = "attack" | "use";

/** A key pressed once. `hotbar-N` selects hotbar slot N. */
export type Key = "inventory" | "close-screen" | "drop" | "respawn" | "hotbar-1" | "hotbar-2" | "hotbar-3" | "hotbar-4" | "hotbar-5" | "hotbar-6" | "hotbar-7" | "hotbar-8" | "hotbar-9";

/** A button clicked once, a button held for `durationMs` (1 to 10 000), or one key pressed. */
export type InteractInput = { click: Button } | { hold: Button; durationMs: number } | { key: Key };

/** A slot of the open menu by its group and index there, or a point of the frame in fractions 0 to 1 from its top left. */
export type GuiTarget = { group: SlotGroup; index: number } | { x: number; y: number };

/** `screen` is the `screen.id` of the observation the click was chosen on. `button` is `left` by default; `shift` holds shift for the click. */
export type ClickArgs = { target: GuiTarget; button?: "left" | "right"; shift?: boolean; screen: number };

export type InteractCore = {
	/** Clicks or holds a button, or presses one key. A click or a key resolves when the client applied it; a hold replaces the running hold or move and resolves at its keys' release, as a move does. */
	interact<I extends InteractInput>(input: I): Promise<Outcome<I extends { hold: Button } ? Held : Applied>>;
	readonly gui: {
		/** Clicks a slot or a point of the open screen as a mouse does, and resolves when the client applied the click. A click on a screen other than `screen` is `StaleScreen`; a click the open screen does not take (only item menus take clicks) is `ScreenNotClickable`. */
		click(args: ClickArgs): Promise<Outcome<Applied>>;
	};
};

export type LogFields = Readonly<Record<string, string | number | boolean | null>>;

export type LogLevel = "info" | "warn" | "error";

export type LogOutcome = Result<{ span: string }, PlumbingError | { kind: "Quota" | "TraceFailed"; message: string }>;

/** An event name, optional scalar fields, and the broker's trace span or refusal. */
export type Log = Readonly<Record<LogLevel, (event: string, fields?: LogFields) => Promise<LogOutcome>>>;

export type Core = InteractCore & {
	/** Sends one request of any kind the broker takes and resolves with the broker's answer as it is: the result, or the refusal. The broker checks it as it checks every request. */
	send<R extends BrokerRequest>(request: R): Promise<BrokerAnswer<R>>;
	readonly events: Events;
	/** The newest frame, the open screen and its title, the HUD, and an open menu's slots and carried stack, and with `pixels: true` the frame's pixels. A helper read in `reads` that the run has off is `ReadOff`: a run's reads are fixed when it starts, and the error's `message` names those on. A run with frames off has no `png` and refuses `pixels: true` as `BadArgument`. */
	observe<A extends ObserveArgs = ObserveArgs>(args?: A): Promise<Outcome<ObservationFor<A>>>;
	/** What the newest frame shows a player, with the run's helper reads and the newest chat lines, as a `FairState` and as the few lines of text the main conversation gets after each bash result. */
	state(): Promise<Outcome<StateDump>>;
	/** Holds the keys for `durationMs` and resolves at their release, with how the hold ended; its `settled` resolves with how far the player moved, once at rest. */
	move(args: MoveArgs): Promise<Outcome<Held>>;
	/** Turns the camera by relative degrees and resolves when the client applied the turn, with the turn it made as `turn`. */
	look(args: LookArgs): Promise<Outcome<Applied>>;
	/** Points the camera at an absolute direction, the turn from where it points when the client applies it, and resolves then, with the turn it made as `turn`. */
	aim(args: AimArgs): Promise<Outcome<Applied>>;
	/** Sends one chat message as the player. Chat holds no key, so it needs no control. */
	say(text: string): Promise<Outcome<Applied>>;
	/** Puts `text` into the main conversation as a note from this program, and resolves with the note's `seq` in the events. A note is never refused for rate: notes that wait go in together as one event, and past 4000 characters of notes in any 60 s the oldest waiting ones are dropped. */
	notify(text: string): Promise<Outcome<{ seq: number }>>;
	/**
	 * Sets a heartbeat and resolves with its id (`h1`, `h2`, ...). It wakes the main conversation with the message `Heartbeat ID: NOTE` after `ms` of play, once, or with `every: true`
	 * each `ms` until it is cancelled or the run ends; time the run is paused does not count. A pending one-shot counts as something of the agent's running, so no nudge comes while it waits.
	 * At most 8 are pending at once; one more is `Busy`. `send({ kind: "heartbeat.list" })` lists the pending ones and `send({ kind: "heartbeat.cancel", heartbeat: ID })` cancels one. A fork's programs cannot set one (`NoControl`).
	 */
	heartbeat(args: HeartbeatArgs): Promise<Outcome<{ id: string }>>;
	/** Ends this program's hold and look at once, and resolves when the keys are released. */
	stop(): Promise<Outcome<Applied>>;
	/**
	 * Takes control of the player from whoever holds it; the newest taker holds it. The old holder's input in flight is refused and its keys released. `held` is false only while the run is paused; control comes back when the pause ends.
	 * If another program takes control from this one, its next call that needs control ends this program with an error naming the taker, unless `onPreempted` is `"return"`: then that call is an `Err` of kind `Preempted`.
	 */
	takeControl(options?: TakeControlOptions): Promise<Outcome<ControlStatus>>;
	/** Lets go of control, if this program holds it: its input in flight ends and its keys are released, and no one holds control. Ending the program does the same. */
	releaseControl(): Promise<Outcome<ControlStatus>>;
	readonly control: {
		/** Whether this program holds control. Only the holder's game actions are sent; the others are `NoControl`. */
		status(): Promise<Outcome<ControlStatus>>;
	};
};

export type Mcsdk = {
	readonly core: Core;
	readonly bot: Bot;
	readonly log: Log;
	readonly waitFor: WaitFor;
	readonly ai: Ai;
	readonly reflex: Reflex;
};

/** The whole SDK as one object. */
export declare const mcsdk: Mcsdk;
