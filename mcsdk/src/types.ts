/** The bridge's name for one input the SDK sent: a move, a look, a chat line or a stop. */
export type CommandId = string;

/** The input went out and the game client applied it. `appliedAt` is in milliseconds on the broker's clock, for ordering only. `ended` says how a move's hold ended. */
export type Applied = { command: CommandId; appliedAt: number; ended?: "duration" | "replaced" | "stopped" };

/** A helper read of the mod. Every one is off in the base environment. */
export type HelperRead = "heightGrid" | "crosshair" | "entities";

export type PlumbingError =
	| { kind: "BadArgument"; phase: "validation"; field: string; message: string }
	| { kind: "ReadOff"; phase: "validation"; read: HelperRead }
	| { kind: "NoControl"; phase: "ownership" }
	| { kind: "StaleCommand"; phase: "ownership" }
	| { kind: "StaleScreen"; phase: "application" }
	| { kind: "Busy"; phase: "dispatch" }
	| { kind: "ClientGone"; phase: "dispatch" }
	| { kind: "ApplicationUnknown"; phase: "application"; command: CommandId }
	| { kind: "Cancelled"; phase: "ownership"; reason: "job-cancelled" | "preempted" | "control-lost" };

/** What every call resolves to. An expected failure is a value, never an exception. */
export type Outcome<T> = { ok: true; value: T } | { ok: false; error: PlumbingError };

/** -1, 0 or 1: back, none or forward; left, none or right. */
export type Axis = -1 | 0 | 1;

export type Gait = "walk" | "sprint" | "sneak";

/** Keys held for `durationMs` (1 to 30 000). A newer move replaces a running one. Sprint needs `forward` 1. */
export type MoveArgs = { forward: Axis; strafe: Axis; gait?: Gait; jump?: boolean; durationMs: number };

/** A turn of the camera by relative degrees: yaw -180 to 180 (positive turns right), pitch -90 to 90 (positive looks down). */
export type LookArgs = { yaw: number; pitch: number };

/** `pixels: true` adds the frame's decoded `pixels` to the observation. */
export type ObserveArgs = { reads?: HelperRead[]; pixels?: boolean };

/** A frame's pixels: `rgba` holds 4 bytes per pixel (red, green, blue, alpha), row by row from the top left, so pixel (x, y) starts at byte `4 * (y * width + x)`. */
export type Pixels = { width: number; height: number; rgba: Uint8Array };

/** What `observe(args)` resolves to: an `Observation`, with `pixels` when `args` asked for them. */
export type ObservationFor<A extends ObserveArgs> = A extends { pixels: true } ? Observation & { pixels: Pixels } : Observation;

/** Whether this execution holds control, and so may send game input. An execution takes control with `takeControl()`; another can take it at any time. */
export type ControlStatus = { held: boolean };

export type ScreenKind = "game" | "inventory" | "container" | "crafting" | "chat" | "death" | "disconnect" | "menu" | "other";

export type Hud = { health: number; hunger: number; armor: number; air: number | null; xpLevel: number };

/** A part of an open menu, named the same in every menu: the player's `hotbar` (0 to 8), the rest of the `inventory` (0 to 26, row by row), `armor` (0 feet to 3 head) and `offhand`, a `crafting` grid (row by row), a `result` slot, and any other `container` (a chest, a furnace), each counted in its own order. */
export type SlotGroup = "hotbar" | "inventory" | "armor" | "offhand" | "crafting" | "result" | "container";

/** What a stack shows: its name as displayed and its size. */
export type Stack = { name: string; count: number };

/** One visible slot of the open menu: its group, its index in the group, and its stack, or null when it is empty. */
export type Slot = { group: SlotGroup; index: number; item: Stack | null };

/**
 * The newest frame and what the client showed with it. `frame` names the frame; `png` is its bytes in base64.
 * `screen` is null when the client does not report its screen; its `id` numbers the open screen and changes whenever another one opens, and is null when the client does not number it. `hud` is null while the HUD is not shown.
 * `slots` are the visible slots of an open inventory, container or crafting screen, and `carried` the stack on the mouse cursor there; empty and null elsewhere.
 */
export type Observation = { frame: string; png: string; capturedAt: string; screen: { id: number | null; kind: ScreenKind; title: string | null } | null; hud: Hud | null; slots: Slot[]; carried: Stack | null };
