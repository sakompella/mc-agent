import type {
	Brand,
	ActionId,
	ActivityId,
	BoundedText,
	BootId,
	BridgeInstant,
	CommandId,
	CommitmentId,
	ControlFence,
	ControlSessionId,
	DecisionId,
	DirectiveId,
	DurationMs,
	EventId,
	GoalId,
	Instant,
	MemoryId,
	MessageId,
	ObservationId,
	Revision,
	SessionId,
	VisualAnchorId,
} from "./ids.ts";

// Time is the process clock of one boot (`Instant`), or UTC text on records. The `boot` event clears every stored instant.

export type Mode = "starting" | "playing" | "recovering" | "paused" | "disconnected" | "stopped";
export type Screen = "play" | "menu" | "death" | "disconnect" | "unknown";
export type PlayerProfile = { name: BoundedText; about: BoundedText };

/** A part of an image, in 0..1 of its width and height. */
export type Rect01 = { x: number; y: number; w: number; h: number };
export type Point01 = { x: number; y: number };

/** An image by content. It carries no file name: a path can leak the scene type. */
export type ImageRef = { sha256: string; bytes: number };

export type EvidenceRef =
	| { kind: "pixels"; observation: ObservationId; region: Rect01 | "full" }
	| { kind: "input"; event: EventId }
	| { kind: "user"; message: MessageId };
export type Evidence = readonly [EvidenceRef, ...EvidenceRef[]];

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

export type VisualSignal =
	| { kind: "hud-change"; evidence: EvidenceRef; suspected: "damage" | "fire" }
	| { kind: "screen"; evidence: EvidenceRef; value: Screen }
	| { kind: "tracking-lost"; anchor: VisualAnchorId; evidence: EvidenceRef }
	| { kind: "scene-change"; evidence: EvidenceRef };

export type Observation = ObservationMeta & { signals: readonly VisualSignal[] };

// Activities and goals

/** Who chose the activity: the player, a request from the owner, or the planner layer above the driver. */
export type ActivityOrigin = { kind: "self" } | { kind: "request"; message: MessageId } | { kind: "planner"; plan: Revision };

export type ActivityState =
	| { kind: "active"; intention: BoundedText; reviewAt: Instant }
	| { kind: "candidate-complete"; result: BoundedText; observation: ObservationId; reviewAt: Instant }
	| { kind: "suspended"; why: BoundedText; resumeWhen: BoundedText }
	| { kind: "finished"; result: BoundedText; evidence: Evidence }
	| { kind: "abandoned"; why: BoundedText };

export type Activity = {
	id: ActivityId;
	origin: ActivityOrigin;
	purpose: BoundedText;
	state: ActivityState;
	goals: readonly GoalId[];
	returnTo: ActivityId | null;
	/** The last visible sign of progress, for the 30 s review rule. */
	progressAt: Instant;
};

export type GoalState =
	| { kind: "active"; next: BoundedText }
	| { kind: "suspended"; why: BoundedText }
	| { kind: "candidate-complete"; evidence: Evidence }
	| { kind: "complete"; evidence: Evidence }
	| { kind: "failed"; why: BoundedText };

export type Goal = {
	id: GoalId;
	parent: GoalId | null;
	revision: Revision;
	objective: BoundedText;
	visibleSuccess: BoundedText;
	state: GoalState;
	attempts: number;
};

export type CommitmentKind = "standing" | "deferred" | "follow";
export type Commitment = {
	id: CommitmentId;
	source: MessageId | null;
	text: BoundedText;
	kind: CommitmentKind;
	/** The activity that discharges it when it finishes. */
	activity: ActivityId | null;
	createdAt: Instant;
};

export type UserMessage = { id: MessageId; kind: "message" | "remember-request"; text: BoundedText; at: Instant };

// Motor actions

export type MotorCapability = "move" | "look" | "interact" | "ui";
export const MOVE_MS = [250, 500, 1000] as const;
export const INTERACT_MS = [250, 500, 1000, 2000] as const;
export const LOOK_OVER_MS = [0, 200, 400] as const;
export type MoveDuration = (typeof MOVE_MS)[number];
export type InteractionDuration = (typeof INTERACT_MS)[number];
export type LookDuration = (typeof LOOK_OVER_MS)[number];
export type Degrees = Brand<number, "Degrees">;
export const HOTBAR_KEYS = ["hotbar-1", "hotbar-2", "hotbar-3", "hotbar-4", "hotbar-5", "hotbar-6", "hotbar-7", "hotbar-8", "hotbar-9"] as const;
export type HotbarKey = (typeof HOTBAR_KEYS)[number];
export type TapKey = "inventory" | HotbarKey | "close_screen" | "respawn";
export type Direction = "forward" | "back" | "left" | "right";

export type MotorIntent =
	| { kind: "move"; direction: Direction; gait: "walk" | "sneak"; jump: boolean; duration: MoveDuration }
	| { kind: "look"; yaw: Degrees; pitch: Degrees; overMs: LookDuration }
	| { kind: "hold-interaction"; button: "attack" | "use"; duration: InteractionDuration; anchor: VisualAnchorId }
	| { kind: "tap"; key: TapKey }
	| { kind: "ui-click"; at: Point01; button: "left" | "right"; modifier: "none" | "shift"; screenEvidence: ObservationId }
	| { kind: "stop" };

export type StopCondition =
	| { kind: "screen-changed" }
	| { kind: "hud-alert" }
	| { kind: "anchor-lost"; anchor: VisualAnchorId }
	| { kind: "region-changed"; anchor: VisualAnchorId }
	| { kind: "no-visible-progress"; windowMs: DurationMs };

export type ActionProposal = { intent: MotorIntent; stopWhen: readonly StopCondition[]; reason: BoundedText };

/** Which call chose the action: the Sonnet driver, or the fast visual controller. */
export type DecisionPath = "driver" | "fast";

export type AcceptedAction = {
	id: ActionId;
	decision: DecisionId;
	goal: GoalId;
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
	| "no-activity"
	| "no-goal"
	| "wrong-screen"
	| "capability"
	| "expired"
	| "mode"
	| "busy-activity"
	| "unknown-id"
	| "no-fresh-evidence"
	| "no-candidate"
	| "memory-conflict"
	| "unsupported"
	| "never-applied"
	| "clock-uncertain";

export type ActionOutcome =
	| { kind: "expired" }
	| { kind: "condition-met"; condition: StopCondition; evidence: EvidenceRef }
	| { kind: "cancelled"; reason: CancelReason }
	| { kind: "superseded"; by: ActionId }
	| { kind: "rejected"; reason: Rejection }
	| { kind: "application-unknown"; command: CommandId | null };

export type ActionState =
	| { kind: "proposed"; action: AcceptedAction }
	| { kind: "admitted"; action: AcceptedAction; command: CommandId }
	| { kind: "running"; action: AcceptedAction; command: CommandId; appliedAt: BridgeInstant; appliedLocal: Instant }
	| { kind: "terminal"; id: ActionId; action: AcceptedAction; outcome: ActionOutcome };

export type ActionOf<K extends ActionState["kind"]> = Extract<ActionState, { kind: K }>;

// Visual intent: what Sonnet tells the fast controller

export type VisualAnchor = { id: VisualAnchorId; observation: ObservationId; region: Rect01 };

export type VisualIntentDraft = {
	instruction: BoundedText;
	anchor: VisualAnchor | null;
	allowed: readonly MotorCapability[];
	reviewAfterMs: DurationMs;
	stopWhen: readonly StopCondition[];
};
export type VisualIntent = VisualIntentDraft & { revision: Revision; activity: ActivityId; validUntil: Instant; reviewAt: Instant };

// Memory

export type MemoryKind = "experience" | "landmark" | "belief" | "routine";
export type MemoryStatus = "current" | "uncertain" | "superseded";
/** What invalidates a remembered claim. */
export type Invalidation = "death" | "relocation" | "disconnect" | "restart";

export type MemoryEntry = {
	id: MemoryId;
	kind: MemoryKind;
	text: BoundedText;
	evidence: Evidence;
	status: MemoryStatus;
	activity: ActivityId | null;
	observedAtUtc: string;
	invalidatedBy: readonly Invalidation[];
};
export type MemoryEntryDraft = {
	kind: MemoryKind;
	text: BoundedText;
	evidence: Evidence;
	activity: ActivityId | null;
	invalidatedBy: readonly Invalidation[];
};
export type MemoryPatch = { add: readonly MemoryEntryDraft[]; supersede: readonly { id: MemoryId; reason: BoundedText }[] };

// The plan: what a slower layer above the driver writes. Stage 1 only stores and shows it.

export type Plan = {
	revision: Revision;
	goals: readonly BoundedText[];
	priorities: readonly BoundedText[];
	avoid: readonly BoundedText[];
	updatedAt: Instant;
};
export type PlanDraft = Omit<Plan, "revision" | "updatedAt">;
export type Directive = { id: DirectiveId; text: BoundedText; at: Instant };
/** A question the driver sent upward and did not wait for. */
export type Escalation = { id: DecisionId; question: BoundedText; evidence: readonly EvidenceRef[]; at: Instant };

// Decisions

/** What a decision was made from. Admission compares it with the state the reply comes back to. */
export type DecisionBasis = {
	observation: ObservationId;
	activityRevision: Revision;
	safetyRevision: Revision;
	inputCursor: EventId;
	memoryRevision: Revision;
	fence: ControlFence;
	path: DecisionPath;
};

export type ActivityDraft = {
	purpose: BoundedText;
	intention: BoundedText;
	visibleSuccess: BoundedText;
	origin: ActivityOrigin;
	/** What happens to the current activity. Needed when one is active. */
	interrupt: { how: "suspend"; why: BoundedText; resumeWhen: BoundedText } | { how: "abandon"; why: BoundedText } | null;
	reviewAfterMs: DurationMs;
};

export type ActivityChange =
	| { kind: "progress"; note: BoundedText }
	| { kind: "candidate-complete"; result: BoundedText }
	| { kind: "complete"; result: BoundedText }
	| { kind: "suspend"; why: BoundedText; resumeWhen: BoundedText }
	| { kind: "resume"; intent: VisualIntentDraft | null }
	| { kind: "abandon"; why: BoundedText }
	| { kind: "revise"; intention: BoundedText; visibleSuccess: BoundedText; reviewAfterMs: DurationMs; intent: VisualIntentDraft | null };

export type CommitmentDraft = { kind: CommitmentKind; text: BoundedText };

export type DecisionReply = DecisionBody & {
	/** The player's free-form running account of what it is doing and why. A new one replaces the old. */
	account?: BoundedText;
};
export type DecisionBody =
	| { kind: "act"; action: ActionProposal; memory: MemoryPatch | null }
	| { kind: "intend"; activity: ActivityDraft; intent: VisualIntentDraft | null; commitment: CommitmentDraft | null; memory: MemoryPatch | null }
	| { kind: "activity-update"; activity: ActivityId; change: ActivityChange; evidence: readonly EvidenceRef[] }
	| { kind: "recall"; query: BoundedText }
	| { kind: "consult"; question: BoundedText; evidence: readonly EvidenceRef[] }
	| { kind: "say"; replyTo: MessageId | null; text: BoundedText; commitment: CommitmentDraft | null; discharge: readonly CommitmentId[] }
	| { kind: "wait"; reason: BoundedText; reviewAfterMs: DurationMs }
	| { kind: "reflect"; memory: MemoryPatch };

/** What a request cost, as the harness counted it before sending. The adapter logs the real size beside it. */
export type RequestSize = { strategy: "card" | "thread"; tokens: number; chars: number; images: number; historyLines: number; omitted: Record<string, number> };

export type DecisionFailure = "timeout" | "parse" | "transport" | "refused" | "aborted";

// History: a long, rolling account in plain text. It is what makes a long context possible without a transcript of tool calls.

export type HistoryKind = "chose" | "outcome" | "event" | "said" | "heard" | "activity" | "account" | "fast";
export type HistoryLine = { boot: number; at: Instant; kind: HistoryKind; text: BoundedText; /** Steps of the fast controller this line stands for. */ count?: number };
/** Older history, folded into one short account per period. */
export type Period = { text: BoundedText; lines: number };
export type TrailFrame = { image: ImageRef; at: Instant; boot: number };

// Events

export type OperatorCommand =
	| { kind: "message"; id: MessageId; text: BoundedText }
	| { kind: "remember-request"; id: MessageId; text: BoundedText }
	| { kind: "pause"; id: CommandId }
	| { kind: "resume"; id: CommandId }
	| { kind: "stop"; id: CommandId };

export type WakeReason =
	| "startup"
	| "restart"
	| "message"
	| "damage"
	| "screen"
	| "activity-finished"
	| "candidate-complete"
	| "review-due"
	| "no-progress"
	| "repeated-failure"
	| "parse-failure"
	| "controller-asks"
	| "intent-ended"
	| "tracking-lost"
	| "connection-restored"
	| "action-ended"
	| "stale-reply"
	| "summary-due"
	| "directive";

export type Wake = { reason: WakeReason; at: Instant };

export type EventBody =
	| { kind: "boot"; boot: BootId; capabilities: readonly MotorCapability[]; bridge: BridgeSessionRef | null }
	| { kind: "visual"; observation: ObservationMeta; signal: VisualSignal }
	| { kind: "action"; action: ActionId; state: ActionState }
	| { kind: "message"; message: UserMessage }
	| { kind: "activity-review-due"; activity: ActivityId | null }
	| { kind: "decision-started"; decision: DecisionId; basis: DecisionBasis; observation: ObservationMeta; packetSha: string; size: RequestSize }
	| { kind: "decision-returned"; decision: DecisionId; basis: DecisionBasis; reply: DecisionReply }
	| { kind: "decision-failed"; decision: DecisionId; path: DecisionPath; why: DecisionFailure; detail: BoundedText | null }
	| { kind: "timer"; timer: "summary-due" | "intent-expired"; intentRevision: Revision | null }
	| { kind: "connection"; what: "frames" | "bridge"; state: "lost" | "restored" }
	| { kind: "budget"; state: "ok" | "throttled" | "exhausted" }
	| { kind: "operator"; command: OperatorCommand }
	| { kind: "directive"; directive: Directive }
	| { kind: "plan-update"; expected: Revision; plan: PlanDraft }
	| { kind: "memory-patch"; expected: Revision; patch: MemoryPatch; observation: ObservationId | null };

export type SessionEvent = EventBody & { id: EventId; at: Instant };

// Session

export type AppliedInput = { action: ActionId; kind: MotorIntent["kind"]; direction: Direction | null; at: Instant };

/** The bridge control session this process holds, and the bridge boot it belongs to. The next process reads it to reconcile. */
export type BridgeSessionRef = { session: ControlSessionId; boot: BootId };

export type ControlState = {
	bridgeSession: BridgeSessionRef | null;
	fence: ControlFence;
	intent: VisualIntent | null;
	action: ActionState | null;
	/** Inputs the bridge applied recently, newest last. Bounded. */
	applied: readonly AppliedInput[];
};

export type Inflight = { decision: DecisionId; startedAt: Instant; basis: DecisionBasis };

export type MemoryState = {
	revision: Revision;
	counter: number;
	entries: Record<MemoryId, MemoryEntry>;
};

export type Belongings = { kind: "known" } | { kind: "uncertain"; since: Instant; why: BoundedText };

export type SessionCounters = { activity: number; goal: number; action: number; decision: number; memory: number; commitment: number; anchor: number };

/** The player. The whole value is JSON: the working snapshot stores it and the journal rebuilds it. */
export type PlayerSession = {
	id: SessionId;
	mode: Mode;
	profile: PlayerProfile;
	boot: BootId | null;
	capabilities: readonly MotorCapability[];
	/** The id of the last event reduced. */
	cursor: EventId;
	activityRevision: Revision;
	safetyRevision: Revision;
	current: ActivityId | null;
	activities: Record<ActivityId, Activity>;
	goals: Record<GoalId, Goal>;
	inbox: readonly UserMessage[];
	commitments: readonly Commitment[];
	memory: MemoryState;
	/** What the player says it is doing and why, in its own words. */
	account: BoundedText | null;
	history: readonly HistoryLine[];
	periods: readonly Period[];
	/** The frames of the last few driver calls, oldest first. Only these go back into a request as pictures. */
	trail: readonly TrailFrame[];
	bootCount: number;
	/** The planner's plan. Null until one is written. Revision-checked like memory. */
	plan: Plan | null;
	directives: readonly Directive[];
	escalations: readonly Escalation[];
	control: ControlState;
	screen: Screen;
	belongings: Belongings;
	wakes: readonly Wake[];
	inflight: { driver: Inflight | null; fast: Inflight | null };
	/** The newest frame the session heard about, and the frames its decisions used. Bounded. */
	frames: { latest: ObservationMeta | null; used: Record<ObservationId, ObservationMeta> };
	/** Applied outcomes in words, newest last. The last five go into a packet. */
	recent: readonly string[];
	/** Harmless changes since the last driver call, coalesced. */
	notes: readonly string[];
	recalled: readonly MemoryId[];
	failures: { parse: number; stale: number; calls: number };
	connection: { frames: "flowing" | "stalled"; bridge: "up" | "lost" };
	budget: "ok" | "throttled" | "exhausted";
	counters: SessionCounters;
};

/** The state change and the work for the shell to do. `reduce` returns this and does nothing else. */
export type Effect =
	| { kind: "start-action"; action: AcceptedAction }
	| { kind: "revoke"; fence: ControlFence; reason: CancelReason }
	| { kind: "say"; replyTo: MessageId | null; text: BoundedText }
	| { kind: "abort-decisions"; why: "stale" | "stop" };

export type Transition = { state: PlayerSession; effects: readonly Effect[] };
