import type {
	ActionId,
	BoundedText,
	BootId,
	BridgeInstant,
	Brand,
	CommandId,
	ControlFence,
	DecisionId,
	DurationMs,
	Instant,
	ObservationId,
	VisualAnchorId,
} from "./ids.ts";
import type { BridgeKey } from "./port.ts";
import type { ScreenKind, ScreenState } from "./screen.ts";

// Time is the process clock of one boot (`Instant`), or UTC text on records.

export type Mode = "starting" | "playing" | "recovering" | "paused" | "disconnected" | "stopped";

/** A part of an image, in 0..1 of its width and height. */
type Rect01 = { x: number; y: number; w: number; h: number };

type Point01 = { x: number; y: number };

/** A visible point or a menu slot on the open screen. The mod resolves a slot to the same mouse click. */
export type ClickTarget = (Point01 & { slot?: never }) | { slot: number; x?: never; y?: never };

/** An image by content. It carries no file name: a path can leak the scene type. */
export type ImageRef = { sha256: string; bytes: number };

// Observations

type ObservationMeta = {
	id: ObservationId;
	bridgeBoot: BootId;
	frameSeq: number;
	capturedAtUtc: string;
	receivedAt: Instant;
	/** An upper bound of the frame's age when it arrived: the bridge's own age plus the transport. */
	captureAgeUpperMs: number;
	image: ImageRef;
};

/** What a frame or a screen state shows has changed. Every signal comes from the screen or the pixels, never from the world. */
export type VisualSignal =
	| { kind: "damage"; from: number; to: number }
	| { kind: "screen"; value: ScreenKind }
	| { kind: "death"; seen: BoundedText }
	| { kind: "tracking-lost"; anchor: VisualAnchorId }
	| { kind: "scene-change" };

export type Observation = ObservationMeta & { signals: readonly VisualSignal[]; screen: ScreenState };

// Motor actions

export type MotorCapability = "move" | "look" | "interact" | "ui";

const MOVE_MS = [250, 500, 1000] as const;

export const INTERACT_MS = [250, 500, 1000, 2000, 5000] as const;

const LOOK_OVER_MS = [0, 200, 400] as const;

type MoveDuration = (typeof MOVE_MS)[number];

type InteractionDuration = (typeof INTERACT_MS)[number];

type LookDuration = (typeof LOOK_OVER_MS)[number];

type Degrees = Brand<number, "Degrees">;

// SAFETY: the callers bound an angle to -90..90 before it is branded.
export const degrees = (n: number): Degrees => n as Degrees;

const HOTBAR_KEYS = ["hotbar-1", "hotbar-2", "hotbar-3", "hotbar-4", "hotbar-5", "hotbar-6", "hotbar-7", "hotbar-8", "hotbar-9"] as const;

type HotbarKey = (typeof HOTBAR_KEYS)[number];

export type TapKey = "inventory" | HotbarKey | "close_screen" | "respawn" | "drop" | "attack" | "use";

type Direction = "forward" | "back" | "left" | "right";

export type MotorIntent =
	| { kind: "move"; direction: Direction; gait: "walk" | "sneak"; jump: boolean; duration: MoveDuration }
	/** A held movement with no duration: it holds until a newer hold or a stop replaces it, or the fence goes. */
	| { kind: "drive"; direction: Direction; gait: "walk" | "sneak"; jump: boolean }
	| { kind: "look"; yaw: Degrees; pitch: Degrees; overMs: LookDuration }
	| { kind: "hold-interaction"; button: "attack" | "use"; duration: InteractionDuration; anchor: VisualAnchorId | null }
	| { kind: "tap"; key: TapKey }
	| { kind: "ui-click"; at: ClickTarget; button: "left" | "right"; modifier: "none" | "shift"; screenEvidence: ObservationId }
	| { kind: "stop" }
	/** Holds exactly these keys: mcsdk's `move`, which can walk forward and strafe at once, and sprint. */
	| { kind: "keys"; keys: readonly BridgeKey[] };

export type StopCondition =
	| { kind: "screen-changed" }
	| { kind: "death" }
	| { kind: "anchor-lost"; anchor: VisualAnchorId }
	| { kind: "scene-change" }
	| { kind: "no-visible-progress"; windowMs: DurationMs };

export type ActionProposal = {
	intent: MotorIntent;
	stopWhen: readonly StopCondition[];
	reason: BoundedText;
	/** The action's completion sends no notice of its own: the sequence that started it reports it. */
	quietCompletion?: true;
};

/** Which part chose the action. The broker sends every input as `direct`; the other paths are the controller agent's (tag `controller-agent-final`). */
export type DecisionPath = "instinct" | "movement" | "gui" | "direct";

export type AcceptedAction = {
	id: ActionId;
	decision: DecisionId | null;
	path: DecisionPath;
	fence: ControlFence;
	basedOn: ObservationId;
	issuedAt: Instant;
	/** The hard end of this action's authority. A lease refresh never moves it. */
	validUntil: Instant;
	proposal: ActionProposal;
};

export type CancelReason = "operator-stop" | "safety" | "request" | "mode" | "decision-failed" | "restart";

export type Rejection =
	| "stale-basis"
	| "stale-fence"
	| "stale-frame"
	| "intervening-input"
	| "wrong-owner"
	| "wrong-screen"
	| "capability"
	| "expired"
	| "mode"
	| "wrong-mode"
	| "unsupported"
	| "never-applied"
	| "clock-uncertain";

export type ActionOutcome =
	| { kind: "expired" }
	| { kind: "condition-met"; condition: StopCondition; seen: BoundedText }
	| { kind: "cancelled"; reason: CancelReason }
	| { kind: "superseded"; by: ActionId }
	| { kind: "rejected"; reason: Rejection }
	| { kind: "application-unknown"; command: CommandId | null };

export type ActionState =
	| { kind: "proposed"; action: AcceptedAction }
	| { kind: "admitted"; action: AcceptedAction; command: CommandId }
	| { kind: "running"; action: AcceptedAction; command: CommandId; appliedAt: BridgeInstant; appliedLocal: Instant }
	| { kind: "terminal"; id: ActionId; action: AcceptedAction; outcome: ActionOutcome };

/**
 * Where an action runs. A hold holds keys: a move, a drive, a held interaction, or a stop, which lets go of them. A pulse is one-shot: a look, a
 * tap or a click. Within one path a pulse runs alongside the hold; a new hold replaces the hold, and a stop ends both.
 */
export type InputSlot = "hold" | "pulse";

export const slotOf = (intent: MotorIntent): InputSlot => (intent.kind === "look" || intent.kind === "tap" || intent.kind === "ui-click" ? "pulse" : "hold");

export type VisualAnchor = { id: VisualAnchorId; observation: ObservationId; region: Rect01 };

// Events

/** What the input controller reports: an action's new state. */
export type EventBody = { kind: "action"; action: ActionId; state: ActionState };
