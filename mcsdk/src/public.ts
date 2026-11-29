import type { Result } from "better-result";

/** The bridge's name for one input the SDK sent: a move, a look, a chat line or a stop. */
export type CommandId = string;

/** A turn of the camera in degrees: positive yaw turns right, positive pitch looks down. */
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

/** Why the client refused an input as `Busy`: its deadline passed before the client could apply it (`expired`), or the client cannot take the input (`unsupported`). A `Busy` for a rate limit has none. */
export type BusyReason = "expired" | "unsupported";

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

/** A turn of the camera by relative degrees: yaw -180 to 180 (positive turns right), pitch -90 to 90 (positive looks down). */
export type LookArgs = Turn;

/** Where `aim` points the camera, as `Observation.camera` gives it: pitch -90 (straight up) to 90 (straight down); yaw is any finite angle, wrapped to -180 up to but not including 180 (0 faces south, 90 west). */
export type AimArgs = Camera;

/** `pixels: true` adds the frame's decoded `pixels` to the observation; a run with frames off refuses it. */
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

/** The HUD as drawn. `air` is there only while bubbles are drawn (underwater or below full air). */
export type Hud = { health: number; hunger: number; armor: number; air?: number; xpLevel: number };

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

/** The `after` of a move or a held button: an `After`, with `moved`, how far the feet went, when the client reported it. */
export type HeldAfter = After & { moved?: Displacement };

/** A bot action's result: the core result, and `after`, which resolves once a frame shows the input (after a hold, once its `settled` did). It never rejects. */
export type BotResult<T, A extends After = After> = T & { readonly after: Promise<BotOutcome<A>> };

/**
 * What ends a bot step early unless its `guards` turn it off: health falls, air falls, another screen opens, or the death screen; and, for a step that holds move keys,
 * on the near ground of the height grid, along each way a key walks, up to three blocks ahead: `lava`, `water` (unless the feet are in water already) and `drop`
 * (ground more than 3 blocks below the feet, in a column with no fluid).
 */
export type Guard = "damage" | "air" | "screen" | "death" | "water" | "lava" | "drop";

/** The guards a bot step keeps: each is on unless set to false. */
export type Guards = { readonly [G in Guard]?: boolean };

/**
 * What ended a bot step: a guard; `until`, its condition (for `mine`, the crosshair's change; for `eat`, hunger rising or the food's count falling); `limit`, its `maxMs`;
 * `blocked`, a walk whose feet stopped moving; `done`, a run of clicks or keys that went through (for `gather`, as many blocks as asked for); `no-result`, a craft whose grid made nothing, its stacks moved back out;
 * `cancelled`, the step's `signal` aborted, its keys released at once; `no-target`, a `gather` that saw no more of its block to reach.
 */
export type StepEnd = Guard | "until" | "limit" | "blocked" | "done" | "no-result" | "cancelled" | "no-target";

/** A hit the player took during a step: why, how much health it took, and what hit the player when a frame showed it (`attacker`, as in the `hurt` event). */
export type Hurt = Omit<Extract<EventBody, { kind: "hurt" }>, "kind">;

/** How a step ended, with `hurt`, the hits it was ended by, when `endedBy` is `damage`: `[]` when the client had not yet reported one a moment after the step ended. */
export type Ending = { endedBy: Exclude<StepEnd, "damage"> } | { endedBy: "damage"; hurt: readonly Hurt[] };

/** A dropped item a pickup wait showed; `name` is there when the run has the `itemNames` read. */
export type Dropped = { name?: string };

/** What the `after` of `hold`, `walk` and `eat` resolves to: a `HeldAfter`, with what ended the step (`blocked` only for `walk`), `changed` being since the frame before its first input. */
export type StepAfter = HeldAfter & Ending;

/** What `mine`'s `after` resolves to: a `StepAfter`, with `dropped`, the dropped items the frames of its pickup wait showed, at most at once; `[]` when none was seen. */
export type MineAfter = StepAfter & { dropped: readonly Dropped[] };

/** Why `gather` gave up on a block: its walk was `blocked` even with a jump, its distance stopped shrinking (`no-progress`), the block went out of view on the way (`lost`), it could not be brought under the crosshair within reach (`unreachable`), the block broke but no drop reached the inventory (`no-pickup`), the best tool held cannot harvest it (`no-tool`), or the walk to the block or onto its drop met the `water`, `lava` or `drop` guard. */
export type SkipReason = "blocked" | "no-progress" | "lost" | "unreachable" | "no-pickup" | "no-tool" | "water" | "lava" | "drop";

/** A block `gather` skipped: why, and its distance in whole blocks when it was last seen within twelve. */
export type Skipped = { reason: SkipReason; blocks?: number };

/** `gather`'s options: `count` blocks (1 by default), `maxMs` (60 000 by default), `guards`, `until` (checked on each frame, with `changed` since the call), and `signal`. */
export type GatherOptions = StepControl & { count?: number; maxMs?: number; until?: Until };

/** What `gather`'s `after` resolves to: a `StepAfter` (`changed` since the call), with `got`, the blocks it mined and picked up, `gained`, what the inventory gained in all, `tried`, the blocks it went for, and `skipped`, those it gave up on, and `leaves`, how many blocks of leaves it broke on the line to a block. */
export type GatherAfter = StepAfter & { got: number; gained: readonly Stack[]; tried: number; skipped: readonly Skipped[]; leaves: number };

/** What the `after` of `equip`, `moveItem`, `quickMove` and `craft` resolves to: an `After` with what ended the step. They move and hold nothing. */
export type ClickAfter = After & Ending;

/** A bot step's result: the `Applied` of its first input, with `ended` that of its last, resolved once its keys are up, and `after`, which never rejects. */
export type StepResult<A extends After = StepAfter> = Applied & { readonly after: Promise<BotOutcome<A>> };

/** A condition a held step checks on each frame: what the frame shows a player, and what changed since the frame before the step. */
export type Until = (seen: { state: FairState; changed: Changed }) => boolean | Promise<boolean>;

/**
 * What every bot step takes besides its own options: `guards` turns guards off, and `signal` ends the step when it aborts, as `cancelled`, with its keys released at once. A step called with a signal that
 * is already aborted sends nothing and fails `Aborted`. The click steps (`equip`, `moveItem`, `quickMove`, `craft`) are a few clicks that take well under a second: they look at the signal before their
 * first input and then finish, so an abort never leaves a stack on the cursor or a screen open.
 */
export type StepControl = { guards?: Guards; signal?: AbortSignal };

/** `maxMs` is a positive safe integer. */
export type StepOptions = StepControl & { until?: Until; maxMs: number };

/** The move keys of a held move: `MoveArgs` without its duration. */
export type MoveKeys = Omit<MoveArgs, "durationMs">;

/** The keys `walk` and `hold` take: each is released unless given, `forward` and `strafe` being 0. */
export type WalkKeys = Partial<MoveKeys>;

/** `mine`'s options: `maxMs` (10 000 unless given), `pickupMs`, how long to wait for the drop to reach the inventory once the crosshair left the block (1500 unless given, 0 not at all), and `guards`. */
export type MineOptions = StepControl & { maxMs?: number; pickupMs?: number };

/** `surface`'s options: `maxMs` (15 000 by default), `guards` (the `air` guard is off unless `guards` turns it on) and `signal`. */
export type SurfaceOptions = StepControl & { maxMs?: number };

/** A slot of the open menu, or with no menu open of the player's own inventory, by its group and index there. */
export type SlotPlace = { group: SlotGroup; index: number };

/** A crafting pattern: up to three rows of up to three item ids (`oak_log`), null for an empty cell, laid from the grid's top left. */
export type CraftGrid = readonly (readonly (string | null)[])[];

/**
 * Why a bot step was refused before any input was sent, besides a `PlumbingError`: no stack of `item` is in the inventory (or too few for a craft);
 * the open screen is not one the step works from; nothing within reach is under the crosshair (or the run has the crosshair read off).
 */
export type BotRefusal =
	| { kind: "NoItem"; phase: "validation"; item: string; message: string }
	| { kind: "WrongScreen"; phase: "validation"; screen?: ScreenKind; message: string }
	| { kind: "NoTarget"; phase: "validation"; reason: "read-off" | "nothing" | "out-of-reach"; message: string }
	| { kind: "Aborted"; phase: "validation"; message: string };

/** What a bot step fails with before the bot says more of it: `BotError` is this with a `code` and a `hint`. */
export type BotProblem = PlumbingError | BotRefusal;

/** Every bot error carries a `code` from a closed set, and a `hint` for the next call. */
export type BotError = BotProblem & Failure;

export type BotOutcome<T> = Result<T, BotError>;

/**
 * The porcelain tier, built on `core` alone. Each action observes, sends the core action, resolves when the core action does, and observes again once a frame shows its input:
 * `after` starts at once, so an input sent before it resolves can show in its frame. The steps (`hold` to `craft`) run several core inputs, are guarded, and say in `after` what ended them.
 */
export type Bot = {
	/** The newest frame's id and what it shows a player, with every helper read the run has on. */
	observe(): Promise<BotOutcome<{ frame: string; state: FairState }>>;
	move(args: MoveArgs): Promise<BotOutcome<BotResult<Held, HeldAfter>>>;
	look(args: LookArgs): Promise<BotOutcome<BotResult<Applied>>>;
	aim(args: AimArgs): Promise<BotOutcome<BotResult<Applied>>>;
	interact<I extends InteractInput>(input: I): Promise<BotOutcome<I extends { hold: Button } ? BotResult<Held, HeldAfter> : BotResult<Applied>>>;
	readonly gui: { click(args: ClickArgs): Promise<BotOutcome<BotResult<Applied>>> };
	/** Holds a button or move keys until `until` holds, a guard fires or `maxMs` pass. */
	hold(action: Button | WalkKeys, options: StepOptions): Promise<BotOutcome<StepResult>>;
	/** Holds attack on what the crosshair meets within reach until the crosshair names another block or nothing, or the target leaves reach (its distance changing within reach does not end it), then waits up to `pickupMs` (1500 by default, 0 not at all) for the drop to reach the inventory. `maxMs` is 10 000 by default. `after.dropped` names the dropped items seen. */
	mine(options?: MineOptions): Promise<BotOutcome<StepResult<MineAfter>>>;
	/** Swims up out of water: looks straight up and holds jump until the head is out of the water (no air shown, or the air rising), and forward too once 2 s of jump alone have not brought it out. `endedBy` is `until` once out, else `limit` at `maxMs` (15 000 by default); the `air` guard is off unless `guards` turns it on. */
	surface(options?: SurfaceOptions): Promise<BotOutcome<StepResult>>;
	/** Holds the move keys (`forward` and `strafe` are 0 unless given) until the feet stop moving, `until` holds, a guard fires or `maxMs` pass, for example `walk({ forward: 1, maxMs: 2000 })`. */
	walk(args: WalkKeys & StepOptions): Promise<BotOutcome<StepResult>>;
	/** Selects the hotbar slot holding `name`; from the inventory, opens it, moves the stack into an empty hotbar slot (or the selected one, swapping) with clicks, closes it and selects it. From the game screen. */
	equip(name: string, options?: StepControl): Promise<BotOutcome<StepResult<ClickAfter>>>;
	/** Equips `name` unless it is selected, and holds use until hunger rises or the selected stack shrinks. `maxMs` is 3000 by default. */
	eat(name: string, options?: Partial<Omit<StepOptions, "until">>): Promise<BotOutcome<StepResult>>;
	/**
	 * Collects up to `count` (1 by default) blocks of the game id `id` (`oak_log`) from what the frames show, until `maxMs` (60 000 by default), a guard (but `water`, `lava` and `drop`, below), `until` or `signal` ends it. For each block it finds the nearest
	 * one in sight (`around` in any direction, else in view by `visibleSurfaces`, or the crosshair's), turns to it, walks toward it until the crosshair is on it within reach, equips the best tool it holds for it, mines it and walks onto the drop to pick it up.
	 * A block it cannot reach (the walk is blocked even with a jump, its distance stops shrinking, or the `water`, `lava` or `drop` guard ends the walk to it) is skipped and the next one tried; with none in view it turns once round. Leaves that stand on the line to the block (any `*_leaves`, and no other block) are broken first, each with the crosshair on it. It never digs through anything else, bridges or finds a path.
	 * `after` says how many blocks it got (by inventory gain), what the inventory gained, how many blocks it tried and which it skipped and why, how many leaves it broke, and `endedBy`: `done` at `count`, `no-target` with none left to reach.
	 */
	gather(id: string, options?: GatherOptions): Promise<BotOutcome<StepResult<GatherAfter>>>;
	/**
	 * Whispers `text` to the player `name` with the game's own command, `/msg NAME TEXT`, which any player may use. The whisper is sent when the client takes it; whether `name` is on the server is for the server to say, as a chat message back.
	 * `text` is blank-free and, with the command, at most 256 characters. A whisper to you arrives as a `whisper` event.
	 */
	msg(name: string, text: string): Promise<BotOutcome<Applied>>;
	/** The slots holding `name`: of the open menu, or with none open of the player's own inventory. */
	findSlots(name: string): Promise<BotOutcome<Slot[]>>;
	/** Moves `count` (all by default) of the stack in `from` to `to` on the open menu with clicks: a whole stack is picked up and placed (swapping with another item, any rest going back), part of one is split off with right clicks. */
	moveItem(args: { from: SlotPlace; to: SlotPlace; count?: number } & StepControl): Promise<BotOutcome<StepResult<ClickAfter>>>;
	/** Shift-clicks `slot` on the open menu: its stack moves across, as the game moves it. */
	quickMove(slot: SlotPlace, options?: StepControl): Promise<BotOutcome<StepResult<ClickAfter>>>;
	/**
	 * Lays `grid` into the crafting grid, `count` (1 by default) of each name per cell, takes the result with a shift-click and reports the change. A pattern of up to 2x2
	 * uses the inventory's grid, opened and closed for it from the game screen; a 3x3 one needs an open crafting table. No recipe is known: a grid that makes nothing ends `no-result`.
	 */
	craft(args: { grid: CraftGrid; count?: number } & StepControl): Promise<BotOutcome<StepResult<ClickAfter>>>;
};

export type AiJson = string | number | boolean | null | readonly AiJson[] | { readonly [key: string]: AiJson };

/**
 * Why the broker refused an image file: its path is not below the workspace, it or a directory on its way is a symlink, it does not exist,
 * it is not a regular file, it is not a PNG or JPEG, it is larger than 3 MiB, or the broker could not read it.
 */
export type ImageProblem = "outside-workspace" | "symlink" | "missing" | "not-a-file" | "not-an-image" | "too-large" | "unreadable";

export type AiError =
	| { kind: "BadArgument" | "UnknownAlias" | "UnknownFrame" | "SpendCap" | "Busy" | "ModelError" | "ClientGone" | "Cancelled"; message: string }
	| { kind: "BadImage"; reason: ImageProblem; message: string };

/** An image for a model: a frame id from `core.observe`, or `{ path }`, a PNG or JPEG file in the workspace, relative to `/work` or absolute below it. A run with frames off refuses every image as `BadArgument`. */
export type ModelImage = string | { path: string };

export type AiOutcome<T> = Result<T, AiError>;

export type GenerateArgs = { model: string; prompt: string; images?: readonly ModelImage[]; schema?: object };

export type DecisionArgs<C extends Record<string, string> = Record<string, string>> = { model: string; prompt: string; images?: readonly ModelImage[]; choices: C };

export type Decision<C extends Record<string, string> = Record<string, string>> = { choice: keyof C & string; probabilities: { [K in keyof C]: number } };

/** Why the player was hurt, in the words the game's own damage type gives, grouped: a closed set (the mod's `HurtCause`). */
export const HURT_CAUSES = [
	"melee",
	"projectile",
	"explosion",
	"fall",
	"fire",
	"lava",
	"drowning",
	"starvation",
	"suffocation",
	"thorns",
	"magic",
	"lightning",
	"freezing",
	"void",
	"falling_block",
	"other",
] as const;

export type HurtCause = (typeof HURT_CAUSES)[number];

/** What hurt the player, as far as the frames showed it: its game id, `blocks` its distance in whole blocks when it was within 12, and `side` the third of the screen it was in. */
export type HurtAttacker = { kind: string; blocks?: number; side: "left" | "ahead" | "right" };

export type EventBody =
	| { kind: "chat"; sender: string; own: boolean; text: string }
	| { kind: "server"; text: string }
	| { kind: "whisper"; from: string; to: string; text: string; own: boolean }
	| { kind: "hurt"; cause: HurtCause; amount: number; attacker?: HurtAttacker }
	| { kind: "disconnected"; reason: string; rejoining: boolean }
	| { kind: "reconnected"; attempts: number }
	| { kind: "chat.gap"; lost?: number }
	| { kind: "subtitles.changed"; rows: SubtitleRow[] }
	| { kind: "subtitles.gap"; lost?: number }
	| { kind: "screen.changed"; screen?: { kind: ScreenKind; title?: string; id?: number } }
	| { kind: "hud.changed"; hud?: Hud }
	| { kind: "hotbar.changed"; from?: Hotbar; to?: Hotbar }
	| { kind: "death" }
	| { kind: "control.granted"; execution: string }
	| { kind: "control.lost"; execution: string; reason: "preempted" | "ended" | "paused" }
	| { kind: "note"; execution: string; program?: string; text: string }
	| { kind: "gap"; from: number; to: number };

export type GameEvent = EventBody & { seq: number; time: string };

export type EventsArgs = { cursor: number | null; waitMs?: number };

export type EventsBatch = { cursor: number; events: GameEvent[] };

/** A drop in health between two HUD readings, derived from `hud.changed`: health went `from` one value `to` a lower one. `seq` and `time` are those of the `hud.changed` that showed the drop. */
export type DamageEvent = { kind: "damage"; from: number; to: number; seq: number; time: string };

/** How many of `item` hotbar `slot` (0 to 8) held went `from` one number `to` another, 0 when the item is not there. */
export type HotbarCount = { slot: number; item: string; from: number; to: number };

/**
 * A change in how many of `item` one hotbar `slot` holds between two hotbar readings, derived from `hotbar.changed`: the count went `from` one value `to` another,
 * 0 when the item is not there. A slot whose item changed gives one for the item that left and one for the item that came. `seq` and `time` are those of the `hotbar.changed`.
 */
export type HotbarSlotEvent = { kind: "hotbar.slot" } & HotbarCount & { seq: number; time: string };

/** What `events.on` hands a handler: a journal event, or a `damage` or `hotbar.slot` derived from the journal. */
export type SubscribedEvent = GameEvent | DamageEvent | HotbarSlotEvent;

export type SubscribedKind = SubscribedEvent["kind"];

/** A running `events.on`. `stop()` ends it at once: no handler starts after it. `ended` resolves when it ends: `Ok` once stopped, `Err` on a plumbing error; it rejects with what a handler threw. */
export type Subscription = { stop(): void; readonly ended: Promise<Outcome<void>> };

export type Events = {
	read(args: EventsArgs): Promise<Outcome<EventsBatch>>;
	stream(args?: { cursor?: number }): AsyncGenerator<Outcome<GameEvent>>;
	/** Runs `handler` for each event of the `kinds` that comes after the call, one at a time and in order: each waits for the handler before it to settle. */
	on<K extends SubscribedKind>(kinds: readonly K[], handler: (event: Extract<SubscribedEvent, { kind: K }>) => void | Promise<void>): Subscription;
	/**
	 * An `AbortSignal` that aborts when an event of the `kinds` that matches `predicate` (any, without one) comes after the call, with that event as the signal's `reason`. It stops listening once aborted.
	 * It composes with `AbortSignal.any([...])` and `AbortSignal.timeout(ms)`, and is what a step's `signal` takes. It listens from the call (an event within the first round trip to the broker can be missed) until it aborts:
	 * at most 32 listen at once, and making one more ends the oldest, which then never aborts. If `predicate` throws, the signal aborts with what it threw.
	 */
	signal<K extends SubscribedKind>(kinds: readonly K[], predicate?: (event: Extract<SubscribedEvent, { kind: K }>) => boolean): AbortSignal;
};

export type WaitInput = { kind: "event"; event: GameEvent } | { kind: "observation"; observation: Observation };

export type WaitFor = (predicate: (input: WaitInput) => boolean | Promise<boolean>, options: { timeoutMs: number }) => Promise<Outcome<{ held: boolean }>>;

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

/** `schema`, a JSON Schema with the rules of `generate`'s, makes the fork answer JSON that fits it instead of text. */
export type ForkArgs = { task: string; tools?: readonly string[]; schema?: object };

export type ReflexArgs = { instruction: string; model?: string; maxMs: number; signal?: AbortSignal };

export type ReflexEnd = { ended: "handed-back"; reason: string } | { ended: "expired" } | { ended: "cancelled" };

export type ReflexOutcome = Result<ReflexEnd, PlumbingError | AiError>;

export type ErrorCode =
	| "bad-json"
	| "bad-request"
	| "unknown-kind"
	| "too-large"
	| "not-bound"
	| "execution-ended"
	| "no-control"
	| "preempted"
	| "read-off"
	| "client-gone"
	| "trace-failed"
	| "unknown-alias"
	| "unknown-frame"
	| "spend-cap"
	| "busy"
	| "quota"
	| "model-error"
	| "bad-image"
	| "frames-off";

/** A request the broker refused, as it says so. `field` is a JSON pointer into the request at what was refused, for `bad-request` and `read-off`; `reason` says what is wrong with the image of a `bad-image`; `by` and `at` say who took control and when, for `preempted`. */
export type Refusal = { code: ErrorCode; message: string; field?: string; reason?: ImageProblem; by?: string; at?: string };

/** A game action's outcome as the broker sends it, as JSON. */
export type WireOutcome<T> = { ok: true; value: T } | { ok: false; error: PlumbingError };

/** An observation as the broker sends it: the pixels' bytes are base64. */
export type WireObservation = Observation & { pixels?: { width: number; height: number; rgba: string } };

/** A papercut report: what got in the way in the SDK or the harness (at most 500 characters), what was expected and what happened (at most 4000 each), and how to see it again (at most 8000). */
export type Papercut = { summary: string; expected: string; happened: string; reproduce?: string };

/** A heartbeat to set: one wake-up of the main conversation after `ms` of play (5 000 to 86 400 000), or with `every` one each `ms` until it is cancelled or the run ends, with `note` (1 to 1000 characters, not blank) in its message. */
export type HeartbeatArgs = { ms: number; every?: boolean; note?: string };

/** A pending heartbeat: its id, whether it repeats, its delay or period, the play time left until it fires next, and its note. */
export type PendingHeartbeat = { id: string; every: boolean; ms: number; leftMs: number; note: string | null };

/** What an execution says of itself in `hello`: the span it hangs under, and the path and source of the program it runs. */
export type Hello = { parent?: string; program?: { path: string; source?: string } };

/**
 * Every request kind the broker takes from the sandbox, with its arguments and the result it answers. The SDK's calls are built on these;
 * `core.send` sends any of them as it is. The connection says `hello` before its first request, so another `hello` is refused.
 */
export type BrokerRequests = {
	ping: { args: {}; result: { pong: true } };
	hello: { args: { protocol: number } & Hello; result: { run: string; execution: string; protocol: number } };
	observe: { args: ObserveArgs; result: WireObservation };
	state: { args: {}; result: StateDump };
	"events.read": { args: EventsArgs; result: EventsBatch };
	move: { args: MoveArgs; result: WireOutcome<Applied> };
	look: { args: LookArgs; result: WireOutcome<Applied> };
	aim: { args: AimArgs; result: WireOutcome<Applied> };
	interact: { args: { input: InteractInput }; result: WireOutcome<Applied> };
	settled: { args: { command: CommandId }; result: WireOutcome<Settled> };
	"gui.click": { args: ClickArgs; result: WireOutcome<Applied> };
	say: { args: { text: string }; result: WireOutcome<Applied> };
	stop: { args: {}; result: WireOutcome<Applied> };
	"control.status": { args: {}; result: ControlStatus };
	"control.take": { args: {}; result: ControlStatus };
	"control.release": { args: {}; result: ControlStatus };
	log: { args: { level?: LogLevel; event: string; fields?: LogFields }; result: { span: string } };
	papercut: { args: Papercut; result: { recorded: true } };
	notify: { args: { text: string }; result: { seq: number } };
	heartbeat: { args: HeartbeatArgs; result: { id: string } };
	"heartbeat.list": { args: {}; result: { heartbeats: PendingHeartbeat[] } };
	"heartbeat.cancel": { args: { heartbeat: string }; result: { cancelled: string } };
	"ai.generate": { args: GenerateArgs; result: AiJson };
	"ai.decide": { args: DecisionArgs; result: Decision };
	"ai.fork": { args: ForkArgs; result: AiJson };
};

/** One broker request: its `kind` and its arguments. */
export type BrokerRequest = { [K in keyof BrokerRequests]: { kind: K } & BrokerRequests[K]["args"] }[keyof BrokerRequests];

/** The broker's answer to `request`: its result, or its refusal. */
export type BrokerAnswer<R extends BrokerRequest> = Result<BrokerRequests[R["kind"]]["result"], Refusal>;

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

/** The three AI APIs (ADR-0043), each answered as an `AiOutcome`. */
export type Ai = {
	/** One clean-context model call: text, or JSON checked against `schema`. */
	generate<S extends object = never>(args: Omit<GenerateArgs, "schema"> & { schema?: S }): Promise<AiOutcome<[S] extends [never] ? string : AiJson>>;
	/** A typed decision among `choices`: the chosen id and a probability for each. */
	decide<C extends Record<string, string>>(args: DecisionArgs<C>): Promise<AiOutcome<Decision<C>>>;
	/** A separate conversation from the main conversation's committed history. Resolves when it calls fork_answer: text, or JSON that fits `schema`. */
	fork<S extends object = never>(args: Omit<ForkArgs, "schema"> & { schema?: S }): Promise<AiOutcome<[S] extends [never] ? string : AiJson>>;
};

export type Reflex = {
	run(args: ReflexArgs): Promise<ReflexOutcome>;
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
