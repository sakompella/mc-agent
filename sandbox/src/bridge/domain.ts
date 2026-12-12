import type { ActionId, Brand, CommandId, ControlFence, Instant, ObservationId, BridgeInstant } from "./ids.ts";
import type { BridgeKey, Turn } from "./port.ts";

// Time is the process clock of one boot (`Instant`), or UTC text on records.

type Point01 = { x: number; y: number };

/** A visible point or a menu slot on the open screen. The mod resolves a slot to the same mouse click. */
export type ClickTarget = (Point01 & { slot?: never }) | { slot: number; x?: never; y?: never };

export type MotorCapability = "move" | "look" | "interact" | "ui";

type Degrees = Brand<number, "Degrees">;

// SAFETY: the callers bound an angle to -180..180 before it is branded.
export const degrees = (n: number): Degrees => n as Degrees;

const HOTBAR_KEYS = ["hotbar-1", "hotbar-2", "hotbar-3", "hotbar-4", "hotbar-5", "hotbar-6", "hotbar-7", "hotbar-8", "hotbar-9"] as const;

type HotbarKey = (typeof HOTBAR_KEYS)[number];

export type TapKey = "inventory" | HotbarKey | "close_screen" | "respawn" | "drop" | "attack" | "use";

/** `keys` holds exactly these keys until the action's end: mcsdk's `move`, which can walk forward and strafe at once, and sprint, or a held button. The others are one-shot. `aim`'s angles are the absolute direction of `Observation.camera`. */
export type MotorIntent =
	| { kind: "keys"; keys: readonly BridgeKey[] }
	| { kind: "look"; yaw: Degrees; pitch: Degrees }
	| { kind: "aim"; yaw: Degrees; pitch: Degrees }
	| { kind: "tap"; key: TapKey }
	| { kind: "ui-click"; at: ClickTarget; button: "left" | "right"; modifier: "none" | "shift" };

export type AcceptedAction = {
	id: ActionId;
	fence: ControlFence;
	basedOn: ObservationId;
	/** The hard end of this action's authority. A lease refresh never moves it. */
	validUntil: Instant;
	intent: MotorIntent;
};

export type CancelReason = "operator-stop" | "safety" | "request";

export type Rejection = "stale-fence" | "stale-frame" | "wrong-screen" | "screen-not-clickable" | "capability" | "expired" | "unsupported" | "unknown-input" | "clock-uncertain" | "bad-sequence";

export type ActionOutcome =
	| { kind: "expired" }
	| { kind: "cancelled"; reason: CancelReason }
	| { kind: "superseded"; by: ActionId }
	| { kind: "rejected"; reason: Rejection }
	| { kind: "application-unknown"; command: CommandId | null };

export type ActionState =
	| { kind: "admitted"; action: AcceptedAction; command: CommandId }
	| { kind: "running"; action: AcceptedAction; command: CommandId; sentAt: Instant; appliedAt: BridgeInstant; appliedLocal: Instant; turn: Turn | null }
	| { kind: "terminal"; id: ActionId; action: AcceptedAction; outcome: ActionOutcome };

/** Where an action runs. A hold holds keys; a pulse is one-shot: a look, a tap or a click. A pulse runs alongside the hold, and a new action replaces the one in its own slot. */
export type InputSlot = "hold" | "pulse";

export const slotOf = (intent: MotorIntent): InputSlot => (intent.kind === "keys" ? "hold" : "pulse");

/** What the input controller reports: an action's new state. */
export type EventBody = { kind: "action"; action: ActionId; state: ActionState };
