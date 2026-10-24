import type {
	ActionId,
	BoundedText,
	BootId,
	BridgeInstant,
	Brand,
	CommandId,
	ControlFence,
	ControlSessionId,
	DecisionId,
	DurationMs,
	EventId,
	Instant,
	ChatSendId,
	ObservationId,
	Revision,
	SessionId,
	VisualAnchorId,
} from "./ids.ts";
import type { ChatArrival, ChatCursor } from "./chat.ts";
import type { BridgeKey } from "./port.ts";
import type { ScreenKind, ScreenState } from "./screen.ts";

// Time is the process clock of one boot (`Instant`), or UTC text on records. The `boot` event clears every stored instant.

export type Mode = "starting" | "playing" | "recovering" | "paused" | "disconnected" | "stopped";

/** How the agent acts under an instruction (ADR-0021): in cruise the held drive keeps going while instinct updates it, in careful movement chooses each bounded action. */
export type ActionMode = "cruise" | "careful";

export type AgentProfile = { name: BoundedText; about: BoundedText };

/** A part of an image, in 0..1 of its width and height. */
export type Rect01 = { x: number; y: number; w: number; h: number };

export type Point01 = { x: number; y: number };

/** A visible point or a menu slot on the open screen. The mod resolves a slot to the same mouse click. */
export type ClickTarget = (Point01 & { slot?: never }) | { slot: number; x?: never; y?: never };

/** An image by content. It carries no file name: a path can leak the scene type. */
export type ImageRef = { sha256: string; bytes: number };

// Observations

export type ObservationMeta = {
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

export const MOVE_MS = [250, 500, 1000] as const;

export const INTERACT_MS = [250, 500, 1000, 2000, 5000] as const;

export const LOOK_OVER_MS = [0, 200, 400] as const;

export type MoveDuration = (typeof MOVE_MS)[number];

export type InteractionDuration = (typeof INTERACT_MS)[number];

export type LookDuration = (typeof LOOK_OVER_MS)[number];

export type Degrees = Brand<number, "Degrees">;

// SAFETY: the tools and the controllers bound an angle to -90..90 before it is branded.
export const degrees = (n: number): Degrees => n as Degrees;

export const HOTBAR_KEYS = ["hotbar-1", "hotbar-2", "hotbar-3", "hotbar-4", "hotbar-5", "hotbar-6", "hotbar-7", "hotbar-8", "hotbar-9"] as const;

export type HotbarKey = (typeof HOTBAR_KEYS)[number];

/** `drop`, `attack` and `use` are pressed only by the programming agent's `interact` (mcsdk); the controller agent's tools never offer them. */
export type TapKey = "inventory" | HotbarKey | "close_screen" | "respawn" | "drop" | "attack" | "use";

export const TAP_KEYS = ["inventory", ...HOTBAR_KEYS, "close_screen", "respawn", "drop", "attack", "use"] as const satisfies readonly TapKey[];

export type Direction = "forward" | "back" | "left" | "right";

export type MotorIntent =
	| { kind: "move"; direction: Direction; gait: "walk" | "sneak"; jump: boolean; duration: MoveDuration }
	/** Cruise's held movement. It has no duration: it holds until the instruction ends, a newer hold or a stop replaces it, or the fence goes. */
	| { kind: "drive"; direction: Direction; gait: "walk" | "sneak"; jump: boolean }
	| { kind: "look"; yaw: Degrees; pitch: Degrees; overMs: LookDuration }
	| { kind: "hold-interaction"; button: "attack" | "use"; duration: InteractionDuration; anchor: VisualAnchorId | null }
	| { kind: "tap"; key: TapKey }
	| { kind: "ui-click"; at: ClickTarget; button: "left" | "right"; modifier: "none" | "shift"; screenEvidence: ObservationId }
	| { kind: "stop" }
	/** Holds exactly these keys: the programming agent's `move` (mcsdk), which can walk forward and strafe at once, and sprint. The controller agent never sends it. */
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

/** Which part chose the action: instinct (cruise), movement (careful), the GUI controller, or the main model's own tool call. */
export type DecisionPath = "instinct" | "movement" | "gui" | "direct";

/** The paths that follow the main model's instruction in the game world. Each acts only in its own action mode. */
export type WorldPath = "instinct" | "movement";

export const isWorldPath = (path: DecisionPath): path is WorldPath => path === "instinct" || path === "movement";

/** The path that follows the instruction in an action mode. */
export const worldPathOf = (mode: ActionMode): WorldPath => (mode === "cruise" ? "instinct" : "movement");

/**
 * Movement's review: a request of the movement path that started under cruise, where instinct drives. It can only keep cruise or ask for
 * careful, and holds no input, so no part of the gate asks that its path fits the mode.
 */
export const isReview = (basis: Pick<DecisionBasis, "path" | "actionMode">): boolean => basis.path === "movement" && basis.actionMode === "cruise";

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

export type LiveAction = Exclude<ActionState, { kind: "terminal" }>;

export const isLive = (s: ActionState | null): s is LiveAction => s !== null && s.kind !== "terminal";

/**
 * Where an action runs. A hold holds keys: a move, a drive, a held interaction, or a stop, which lets go of them. A pulse is one-shot: a look, a
 * tap or a click. Within one path a pulse runs alongside the hold; a new hold replaces the hold, and a stop ends both.
 */
export type InputSlot = "hold" | "pulse";

export const slotOf = (intent: MotorIntent): InputSlot => (intent.kind === "look" || intent.kind === "tap" || intent.kind === "ui-click" ? "pulse" : "hold");

export type VisualAnchor = { id: VisualAnchorId; observation: ObservationId; region: Rect01 };

/** What the main model told the movement controller to do. It is a short instruction in words, not a route. */
export type MovementInstruction = {
	text: BoundedText;
	/** Health the player lost since the movement controller last looked. Its next request carries it once; it goes with the instruction. */
	pendingDamage: { from: number; to: number } | null;
	/** Health lost since movement's review last looked, the same drops as `pendingDamage` counted from the review's last request. Its next request carries it once. */
	pendingReviewDamage: { from: number; to: number } | null;
	/**
	 * What the main model did itself since the controller last looked: each of its direct actions, with its outcome, in the order they ended. The
	 * controller's next request carries them once, as the other news does, and they go with the instruction. A direct action does not end the instruction.
	 */
	pendingMindActions: readonly string[];
	anchor: VisualAnchor | null;
	revision: Revision;
	startedAt: Instant;
	/** The instruction ends by itself here. The main model is told, and movement stops. */
	validUntil: Instant;
	/** No visible change for this long is reported. */
	progressWindowMs: DurationMs;
};

export type MovementInstructionDraft = { text: BoundedText; anchor: VisualAnchor | null; ttlMs: DurationMs; progressWindowMs: DurationMs };

// Notes, claims and chat

/** The agent's scratchpad. The harness keeps it, never edits it, and shows it again word for word after a compaction. */
export type Notes = { text: BoundedText | null; revision: Revision };

export type Claim = { text: BoundedText; at: Instant };

export type OperatorCommand =
	| { kind: "pause"; id: CommandId }
	| { kind: "resume"; id: CommandId }
	| { kind: "stop"; id: CommandId };

// Decisions of the controllers

export type DecisionBasis = {
	observation: ObservationId;
	safetyRevision: Revision;
	instructionRevision: Revision | null;
	fence: ControlFence;
	path: DecisionPath;
	/** The action mode the request started under. A reply from a path that does not fit the current mode, or from an earlier mode, is refused. */
	actionMode: ActionMode;
};

export type DecisionFailure = "timeout" | "parse" | "transport" | "refused" | "aborted";

// Events

export type EventBody =
	/**
	 * `screenReported` is false when the mod reports no screen state, so the screen and the HUD are unknown. Journals from before it lack it.
	 * `screen` is the screen the first frame showed, which may be a menu that was open before the session began. Without it the session assumes the game world.
	 * `opening` is the run's opening message, empty for none. Only the first boot shows it. Journals from before it lack it.
	 * `actionMode` is the run's starting action mode. Only the first boot sets it; later boots keep the journaled one. Without it a run starts careful.
	 */
	| { kind: "boot"; boot: BootId; capabilities: readonly MotorCapability[]; bridge: BridgeSessionRef | null; screenReported?: boolean; screen?: ScreenState; opening?: string; actionMode?: ActionMode }
	| { kind: "visual"; observation: ObservationMeta; signal: VisualSignal; screen: ScreenState }
	/** The screen state as the mod reports it now, when it changed without a signal: the HUD, a title or slots. Same screen kind only. */
	| { kind: "screen"; screen: ScreenState }
	| { kind: "action"; action: ActionId; state: ActionState }
	/** One chat message the mod received, from any sender, journaled once. Its own arrivals are journaled too and go to no model. */
	| { kind: "chat"; arrival: ChatArrival }
	/** The run starts reading the mod's chat after this arrival. Earlier messages are not the run's. */
	| { kind: "chat-start"; boot: BootId; after: number }
	/** Chat was lost: the mod started anew (`lost` null), or its buffer dropped `lost` arrivals before they were read. The cursor jumps past them. */
	| { kind: "chat-gap"; boot: BootId; after: number; lost: number | null }
	/** The chat message went into the conversation. */
	| { kind: "chat-delivered"; boot: BootId; seq: number }
	/** The mod took the message the outbox held under this id. */
	| { kind: "said"; send: ChatSendId }
	/** The mod did not confirm the message. `notify` is false when a waiting `say` call reports the failure itself. */
	| { kind: "say-failed"; send: ChatSendId; why: BoundedText; notify: boolean }
	| { kind: "operator"; command: OperatorCommand }
	| { kind: "notes"; text: BoundedText }
	| { kind: "say"; text: BoundedText; claim: boolean }
	| { kind: "instruction"; instruction: MovementInstructionDraft | null; observation: ObservationId | null }
	| { kind: "gui-handoff"; instruction: BoundedText | null; why: "agent" | "screen" | "movement" }
	| { kind: "gui-finished"; decision: DecisionId; outcome: BoundedText; ok: boolean }
	| { kind: "direct"; observation: ObservationMeta; proposal: ActionProposal }
	| { kind: "decision-started"; decision: DecisionId; basis: DecisionBasis; observation: ObservationMeta }
	| { kind: "decision-returned"; decision: DecisionId; path: WorldPath | "gui"; proposal: ActionProposal }
	| { kind: "decision-failed"; decision: DecisionId; path: ControllerPath; why: DecisionFailure; detail: BoundedText | null }
	/** Instinct or movement says the instruction does not fit the picture. `path` is the path whose request this answers; journals from before it lack it, and those hand-backs are movement's. */
	| { kind: "hand-back"; decision: DecisionId; path?: WorldPath; reason: "not-movement" | "unsure"; why: BoundedText }
	/** The mind switched the action mode with its `mode` tool. A switch to the mode in force changes nothing. */
	| { kind: "switch"; mode: ActionMode }
	/**
	 * Movement's answer asks for a mode: `cruise` from its own request in careful, `careful` from its review in cruise. The request it answers
	 * is the one in the slot of that answer, so the mode names the slot. Only the gate decides whether it counts.
	 */
	| { kind: "movement-switch"; decision: DecisionId; mode: ActionMode; why: BoundedText }
	/** Movement's review looked and kept cruise. */
	| { kind: "review-kept"; decision: DecisionId }
	| { kind: "turn" }
	| { kind: "compaction"; tokensBefore: number; summaryChars: number }
	| { kind: "connection"; what: "frames" | "bridge"; state: "lost" | "restored" }
	| { kind: "budget"; state: "ok" | "throttled" | "exhausted" }
	| { kind: "timer"; timer: "instruction-expired" | "no-progress"; instructionRevision: Revision | null }
	/** Nothing was delegated and nothing reached the mind for `idleMs`, so it is given a turn. `scheduled` is true when the mind chose that wait with its `reconsider` tool. */
	| { kind: "mind-idle"; idleMs: number; scheduled: boolean }
	| { kind: "mind-observe"; instructionRevision: Revision; observation: ObservationMeta };

export type SessionEvent = EventBody & { id: EventId; at: Instant };

/** The requests the session waits for, each in its own slot: instinct's, movement's, the GUI controller's, and movement's review in cruise. */
export type ControllerPath = WorldPath | "gui" | "review";

/** The slot a request waits in, from the basis it was recorded under. */
export const slotOfBasis = (basis: DecisionBasis): ControllerPath => (isReview(basis) ? "review" : basis.path === "gui" || basis.path === "instinct" ? basis.path : "movement");

// Session

export type BridgeSessionRef = { session: ControlSessionId; boot: BootId };

export type AppliedInput = { action: ActionId; kind: MotorIntent["kind"]; direction: Direction | null; at: Instant };

/** `movement` is the instruction's controller in the game world: instinct in cruise, movement in careful. */
export type InputOwner = "none" | "movement" | "gui";

export type ControlState = {
	bridgeSession: BridgeSessionRef | null;
	fence: ControlFence;
	/** Who may start input now. The instruction's controller and the GUI controller never both. */
	owner: InputOwner;
	actionMode: ActionMode;
	instruction: MovementInstruction | null;
	/** What the GUI controller was asked for, and what it did lately. Bounded. */
	gui: { instruction: BoundedText | null; recent: readonly string[] };
	/** The held keys and the one-shot input, each the newest action of its slot (`InputSlot`). */
	hold: ActionState | null;
	pulse: ActionState | null;
	/** Inputs the bridge applied recently, newest last. Bounded. */
	applied: readonly AppliedInput[];
	/** Steps the movement controller took under the current instruction. */
	steps: { count: number; since: Instant };
};

/** A chat message the agent said and the mod has not yet taken. Its id is stable, so it is sent again after a restart under the same id. */
export type OutgoingChat = { id: ChatSendId; text: BoundedText };

/**
 * The chat the session has taken in and sent, committed with the events that change it. `cursor` is the last arrival journaled.
 * `undelivered` are arrivals journaled whose input the conversation has not yet taken; a restart delivers them again under their request
 * ids. `outbox` holds what was said and is not yet confirmed sent.
 */
export type ChatState = { cursor: ChatCursor | null; undelivered: readonly ChatArrival[]; outbox: readonly OutgoingChat[] };

export type Inflight = { decision: DecisionId; startedAt: Instant; basis: DecisionBasis };

/** The actions of both slots that have not ended, the hold first. */
export const liveActions = (control: Pick<ControlState, "hold" | "pulse">): LiveAction[] => [control.hold, control.pulse].filter(isLive);

/** Whether nothing runs on the mind's behalf: no instruction (so no drive or bounded move), no live input, no controller holding the input, and the agent plays on. */
export const nothingDelegated = (s: AgentSession): boolean => s.control.instruction === null && s.control.owner === "none" && liveActions(s.control).length === 0 && (s.mode === "playing" || s.mode === "recovering");

/** The agent. The whole value is JSON: the working snapshot stores it and the journal rebuilds it. */
export type AgentSession = {
	id: SessionId;
	mode: Mode;
	profile: AgentProfile;
	boot: BootId | null;
	bootCount: number;
	capabilities: readonly MotorCapability[];
	/** The id of the last event reduced. */
	cursor: EventId;
	safetyRevision: Revision;
	control: ControlState;
	screen: ScreenState;
	/** The newest frame the session heard about, and the frames its decisions used. Bounded. */
	frames: { latest: ObservationMeta | null; used: Record<ObservationId, ObservationMeta> };
	notes: Notes;
	turns: { total: number; sinceReminder: number };
	inflight: Record<ControllerPath, Inflight | null>;
	/** Applied outcomes in words, newest last. */
	recent: readonly string[];
	/** Failed controller calls in a row, and whether the mind was told of this streak. */
	failures: { calls: number; reported: boolean };
	connection: { frames: "flowing" | "stalled"; bridge: "up" | "lost" };
	budget: "ok" | "throttled" | "exhausted";
	/** The last time health dropped, on this boot's clock. */
	lastDamageAt: Instant | null;
	claims: readonly Claim[];
	chat: ChatState;
	compactions: number;
	counters: { action: number; decision: number; instruction: number };
};

/** Something for the main model to read. It becomes a user message in the conversation. */
export type Notice = {
	/** A message, damage, death or a new screen interrupts a turn in progress. The others wait for its end. */
	urgent: boolean;
	text: string;
	/** Attach the newest frame, optionally only when it is proven to show this action and all other applied inputs. */
	frame: boolean | { afterAction: ActionId };
	/** Dropped, not queued, when the mind is in the middle of a turn. */
	onlyIfIdle?: true;
	/** Periodic observations are delivered only while this world instruction and frame still stand. */
	observation?: { id: ObservationId; instructionRevision: Revision };
};

/**
 * A reply or direct action the session did not admit: what was proposed, on which decision and picture, and when. `proposal` is null for
 * a reply that proposed nothing (a hand-back, a failure, a GUI completion). `basedOn` is null when the session no longer holds the
 * request that the reply belongs to.
 */
export type RefusedDecision = { path: DecisionPath; proposal: ActionProposal | null; reason: Rejection; decision: DecisionId | null; basedOn: ObservationId | null; at: Instant };

/** The state change and the work for the shell to do. `reduce` returns this and does nothing else. */
export type Effect =
	/** `ends` are the slots the action ends before it runs: its own slot, and both when it is a stop or comes from another path than what runs. The input controller ends exactly these. */
	| { kind: "start-action"; action: AcceptedAction; ends: readonly InputSlot[] }
	| { kind: "revoke"; fence: ControlFence; reason: CancelReason }
	| { kind: "notify"; notice: Notice }
	| ({ kind: "refused" } & RefusedDecision)
	| { kind: "deliver-chat"; arrival: ChatArrival }
	| { kind: "say"; id: ChatSendId; text: BoundedText }
	| { kind: "claim"; text: BoundedText }
	/** `mode` aborts the calls of instinct, movement and its review, and leaves the GUI controller's. A hint to save cost: it never decides what is stale. */
	| { kind: "abort-decisions"; why: "mode" | "stop" }
	/** Stop renewing this hold's lease: its keys let go when the lease that is out ends. No fence moves and nothing is released. The hold ends with `reason`. */
	| { kind: "stop-renewing"; action: ActionId; reason: CancelReason };

export type Transition = { state: AgentSession; effects: readonly Effect[] };
