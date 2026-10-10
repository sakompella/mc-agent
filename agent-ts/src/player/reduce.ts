import { admit, DEFAULT_LIMITS, type AdmissionLimits } from "./admit.ts";
import type {
	AcceptedAction,
	Activity,
	ActionOutcome,
	ActionState,
	CancelReason,
	Commitment,
	CommitmentDraft,
	DecisionReply,
	Effect,
	EventBody,
	Evidence,
	Goal,
	HistoryKind,
	HistoryLine,
	MemoryPatch,
	Period,
	MotorIntent,
	ObservationMeta,
	OperatorCommand,
	PlayerProfile,
	PlayerSession,
	Screen,
	SessionEvent,
	Transition,
	Wake,
	WakeReason,
	VisualIntent,
} from "./domain.ts";
import type { ActionId, ActivityId, BoundedText, GoalId, Instant, MemoryId, MessageId, ObservationId, Revision, SessionId } from "./ids.ts";
import { fence, mintId, nextFence, nextRevision, plus, revision, text } from "./ids.ts";
import { applyPatch, emptyMemory, invalidate, select } from "./memory.ts";

export const REVIEW_MS = 30_000;
/** A visual intent's hard expiry: a driver review is asked for around 10 s, and at 15 s the controller stops. */
export const INTENT_TTL_MS = 15_000;
const MAX_NOTES = 6;
const MAX_RECENT = 12;
const MAX_APPLIED = 8;
const MAX_FRAMES = 16;
const MAX_DIRECTIVES = 5;
const MAX_ESCALATIONS = 8;
const REPEATED_FAILURES = 3;
/** The rolling history keeps this many lines in full. Past it the oldest HISTORY_FOLD lines become one short period account. */
export const HISTORY_MAX = 1200;
const HISTORY_FOLD = 400;
const MAX_PERIODS = 48;
const MAX_TRAIL = 4;
const MAX_ACCOUNT = 1200;

export function initialSession(args: { id: SessionId; profile: PlayerProfile }): PlayerSession {
	return {
		id: args.id,
		mode: "starting",
		profile: args.profile,
		boot: null,
		capabilities: [],
		cursor: 0 as PlayerSession["cursor"],
		activityRevision: revision(0),
		safetyRevision: revision(0),
		current: null,
		activities: {},
		goals: {},
		inbox: [],
		commitments: [],
		memory: emptyMemory(),
		account: null,
		history: [],
		periods: [],
		trail: [],
		bootCount: 0,
		plan: null,
		directives: [],
		escalations: [],
		control: { bridgeSession: null, fence: fence(1), intent: null, action: null, applied: [] },
		screen: "play",
		belongings: { kind: "known" },
		wakes: [],
		inflight: { driver: null, fast: null },
		frames: { latest: null, used: {} },
		recent: [],
		notes: [],
		recalled: [],
		failures: { parse: 0, stale: 0, calls: 0 },
		connection: { frames: "flowing", bridge: "up" },
		budget: "ok",
		counters: { activity: 0, goal: 0, action: 0, decision: 0, memory: 0, commitment: 0, anchor: 0 },
	};
}

/** How pressing a wake is. The scheduler serves the highest first: operator, interruption, request, activity control, background. */
export const PRIORITY: Record<WakeReason, 0 | 1 | 2 | 3> = {
	damage: 3,
	screen: 3,
	"tracking-lost": 3,
	"connection-restored": 3,
	restart: 3,
	message: 2,
	directive: 2,
	startup: 1,
	"activity-finished": 1,
	"candidate-complete": 1,
	"review-due": 1,
	"no-progress": 1,
	"repeated-failure": 1,
	"parse-failure": 1,
	"controller-asks": 1,
	"intent-ended": 1,
	"action-ended": 1,
	"stale-reply": 1,
	"summary-due": 0,
};

const keepLast = <T>(items: readonly T[], n: number): T[] => (items.length > n ? items.slice(items.length - n) : [...items]);

const describeIntent = (intent: MotorIntent): string => {
	switch (intent.kind) {
		case "move":
			return `${intent.direction} ${intent.duration} ms`;
		case "look":
			return `look ${intent.yaw} degrees`;
		case "tap":
			return `tap ${intent.key}`;
		case "hold-interaction":
			return `${intent.button} ${intent.duration} ms`;
		case "ui-click":
			return "click in the menu";
		case "stop":
			return "stop";
	}
};

const describeOutcome = (action: AcceptedAction, outcome: ActionOutcome): string => {
	const what = describeIntent(action.proposal.intent);
	switch (outcome.kind) {
		case "expired":
			return `${what}: ran its time. This does not say you arrived.`;
		case "condition-met":
			return `${what}: stopped early (${outcome.condition.kind}).`;
		case "cancelled":
			return `${what}: cancelled (${outcome.reason}).`;
		case "superseded":
			return `${what}: replaced by a newer action.`;
		case "rejected":
			return `${what}: not applied (${outcome.reason}).`;
		case "application-unknown":
			return `${what}: UNKNOWN whether it was applied. Look at the picture before repeating it.`;
	}
};

const actionIdOf = (s: ActionState): ActionId => (s.kind === "terminal" ? s.id : s.action.id);
const live = (s: ActionState | null): s is Exclude<ActionState, { kind: "terminal" }> => s !== null && s.kind !== "terminal";

// Small immutable helpers. Each returns a new session.

type Draft = { s: PlayerSession; effects: Effect[]; at: Instant };

const clock = (line: HistoryLine): string => `${Math.floor(line.at / 60_000)}:${String(Math.floor((line.at % 60_000) / 1000)).padStart(2, "0")}`;

/** One short account of a stretch of history: what it chose, which activities it began, how much happened, and its last account. */
export function foldLines(lines: readonly HistoryLine[]): Period {
	const first = lines[0]!;
	const last = lines.at(-1)!;
	const pick = (kind: HistoryKind, n: number, width: number): string[] => [...new Set(lines.filter((l) => l.kind === kind).map((l) => l.text.slice(0, width)))].slice(0, n);
	const parts = [`b${first.boot} ${clock(first)} to b${last.boot} ${clock(last)}`];
	const activities = pick("activity", 8, 80);
	if (activities.length > 0) parts.push(`activities: ${activities.join("; ")}`);
	const chose = pick("chose", 4, 50);
	if (chose.length > 0) parts.push(`chose, for example: ${chose.join("; ")}`);
	const events = lines.filter((l) => l.kind === "event").length;
	if (events > 0) parts.push(`${events} events (${pick("event", 3, 50).join("; ")})`);
	const talk = [...pick("heard", 3, 80).map((t) => `heard "${t}"`), ...pick("said", 2, 80).map((t) => `said "${t}"`)];
	if (talk.length > 0) parts.push(talk.join("; "));
	const steps = lines.reduce((n, l) => n + (l.kind === "fast" ? (l.count ?? 1) : 0), 0);
	if (steps > 0) parts.push(`${steps} fast steps`);
	const account = lines.findLast((l) => l.kind === "account");
	if (account !== undefined) parts.push(`it said: ${account.text.slice(0, 160)}`);
	return { text: text(parts.join(". "), 700), lines: lines.length };
}

function addHistory(d: Draft, kind: HistoryKind, line: string, at: Instant): void {
	const entry: HistoryLine = { boot: d.s.bootCount, at, kind, text: text(line, 400) };
	let history = [...d.s.history, entry];
	let { periods } = d.s;
	if (history.length > HISTORY_MAX) {
		periods = [...periods, foldLines(history.slice(0, HISTORY_FOLD))];
		history = history.slice(HISTORY_FOLD);
		if (periods.length > MAX_PERIODS) {
			const [a, b, ...rest] = periods;
			periods = [{ text: text(`${a!.text} | ${b!.text}`, 700), lines: a!.lines + b!.lines }, ...rest];
		}
	}
	d.s = { ...d.s, history, periods };
}

/** The fast controller takes many small steps. They share one line that counts them. */
function addFastStep(d: Draft, line: string, at: Instant): void {
	const last = d.s.history.at(-1);
	if (last !== undefined && last.kind === "fast" && last.boot === d.s.bootCount && at - last.at < 60_000) {
		const count = (last.count ?? 1) + 1;
		d.s = { ...d.s, history: [...d.s.history.slice(0, -1), { ...last, count, text: text(`the fast controller took ${count} steps (latest: ${line})`, 400) }] };
		return;
	}
	addHistory(d, "fast", `the fast controller took 1 step (${line})`, at);
	const added = d.s.history.at(-1)!;
	d.s = { ...d.s, history: [...d.s.history.slice(0, -1), { ...added, count: 1 }] };
}

const addNote = (d: Draft, line: string): void => {
	d.s = { ...d.s, notes: keepLast([...d.s.notes, line], MAX_NOTES) };
	addHistory(d, "event", line, d.at);
};
const addRecent = (d: Draft, line: string, history = true): void => {
	d.s = { ...d.s, recent: keepLast([...d.s.recent, line], MAX_RECENT) };
	if (history) addHistory(d, "outcome", line, d.at);
};
const addWake = (d: Draft, reason: WakeReason, at: Instant): void => {
	d.s = { ...d.s, wakes: [...d.s.wakes.filter((w) => w.reason !== reason), { reason, at }] };
};
const bumpActivity = (d: Draft): void => {
	d.s = { ...d.s, activityRevision: nextRevision(d.s.activityRevision) };
};
const setControl = (d: Draft, patch: Partial<PlayerSession["control"]>): void => {
	d.s = { ...d.s, control: { ...d.s.control, ...patch } };
};

/** Ends the authority of every earlier input: a new generation, the running action cancelled, the visual intent dropped. */
function revokeInput(d: Draft, reason: CancelReason): void {
	const running = d.s.control.action;
	const next = nextFence(d.s.control.fence);
	if (live(running)) {
		const outcome: ActionOutcome = { kind: "cancelled", reason };
		addRecent(d, describeOutcome(running.action, outcome));
		setControl(d, { action: { kind: "terminal", id: running.action.id, action: running.action, outcome } });
	}
	setControl(d, { fence: next, intent: null });
	d.effects.push({ kind: "revoke", fence: next, reason });
}

/** A change a visible event makes to what is safe: movement is revoked, and replies made before it are stale. */
function bumpSafety(d: Draft, reason: CancelReason): void {
	d.s = { ...d.s, safetyRevision: nextRevision(d.s.safetyRevision) };
	revokeInput(d, reason);
}

const setActivity = (d: Draft, a: Activity): void => {
	d.s = { ...d.s, activities: { ...d.s.activities, [a.id]: a } };
};
const setGoal = (d: Draft, g: Goal): void => {
	d.s = { ...d.s, goals: { ...d.s.goals, [g.id]: g } };
};
const currentGoal = (s: PlayerSession, a: Activity): Goal | undefined => s.goals[a.goals.at(-1)!];

function startActivity(d: Draft, args: { origin: Activity["origin"]; purpose: BoundedText; intention: BoundedText; visibleSuccess: BoundedText; returnTo: ActivityId | null; reviewAfter: number; at: Instant }): Activity {
	const aNum = d.s.counters.activity + 1;
	const gNum = d.s.counters.goal + 1;
	d.s = { ...d.s, counters: { ...d.s.counters, activity: aNum, goal: gNum } };
	const id = mintId<"Activity">("a", aNum);
	const goalId = mintId<"Goal">("g", gNum);
	setGoal(d, { id: goalId, parent: null, revision: d.s.activityRevision, objective: args.intention, visibleSuccess: args.visibleSuccess, state: { kind: "active", next: args.intention }, attempts: 0 });
	const activity: Activity = {
		id,
		origin: args.origin,
		purpose: args.purpose,
		state: { kind: "active", intention: args.intention, reviewAt: plus(args.at, args.reviewAfter) },
		goals: [goalId],
		returnTo: args.returnTo,
		progressAt: args.at,
	};
	setActivity(d, activity);
	d.s = { ...d.s, current: id };
	bumpActivity(d);
	addHistory(d, "activity", `began: ${args.purpose}${args.origin.kind === "request" ? " (the owner asked)" : args.origin.kind === "planner" ? " (the plan said so)" : ""}`, args.at);
	return activity;
}

function applyMemory(d: Draft, patch: MemoryPatch | null, expected: Revision, observation: ObservationMeta | undefined, at: Instant): void {
	if (patch === null) return;
	const result = applyPatch(d.s.memory, expected, patch, observation?.capturedAtUtc ?? "unknown");
	if (result.kind === "committed") d.s = { ...d.s, memory: result.memory };
	else {
		addNote(d, "a memory update was dropped because memory changed while it was written");
		addWake(d, "summary-due", at);
	}
}

function recordFrame(d: Draft, observation: ObservationMeta): void {
	const used: Record<ObservationId, ObservationMeta> = { ...d.s.frames.used, [observation.id]: observation };
	const metas = Object.values(used);
	if (metas.length > MAX_FRAMES) {
		const kept = new Set<ObservationId>();
		for (const a of Object.values(d.s.activities)) if (a.state.kind === "candidate-complete") kept.add(a.state.observation);
		const oldest = metas.filter((m) => !kept.has(m.id)).sort((a, b) => a.receivedAt - b.receivedAt);
		for (const m of oldest.slice(0, metas.length - MAX_FRAMES)) delete used[m.id];
	}
	d.s = { ...d.s, frames: { latest: observation, used } };
}

function addCommitment(d: Draft, draft: CommitmentDraft, source: MessageId | null, activity: ActivityId | null, at: Instant): void {
	const n = d.s.counters.commitment + 1;
	const c: Commitment = { id: mintId<"Commitment">("c", n), source, text: draft.text, kind: draft.kind, activity, createdAt: at };
	d.s = { ...d.s, commitments: [...d.s.commitments, c], counters: { ...d.s.counters, commitment: n } };
}

const surveyDraft = {
	purpose: text("Survey the surroundings and choose something useful to do.", 200),
	intention: text("Look around and pick an activity.", 200),
	visibleSuccess: text("I can name something useful to do from what is visible.", 200),
};

function onBoot(d: Draft, e: Extract<SessionEvent, { kind: "boot" }>): void {
	const first = d.s.boot === null;
	const at = e.at;
	d.s = { ...d.s, bootCount: d.s.bootCount + 1, trail: [] };
	const wasStopped = d.s.mode === "stopped" || d.s.mode === "paused";
	d.s = {
		...d.s,
		boot: e.boot,
		capabilities: e.capabilities,
		frames: { latest: null, used: {} },
		wakes: [],
		inflight: { driver: null, fast: null },
		connection: { frames: "flowing", bridge: "up" },
		screen: "play",
		recalled: [],
		failures: { parse: 0, stale: 0, calls: 0 },
		activities: Object.fromEntries(Object.entries(d.s.activities).map(([id, a]) => [id, rebase(a, at)])) as PlayerSession["activities"],
		mode: wasStopped ? d.s.mode : first ? "starting" : "recovering",
	};
	const running = d.s.control.action;
	if (live(running)) {
		const outcome: ActionOutcome = { kind: "application-unknown", command: running.kind === "proposed" ? null : running.command };
		addRecent(d, describeOutcome(running.action, outcome));
		setControl(d, { action: { kind: "terminal", id: running.action.id, action: running.action, outcome } });
	}
	setControl(d, { applied: [], bridgeSession: e.bridge });
	if (first) {
		startActivity(d, { origin: { kind: "self" }, ...surveyDraft, returnTo: null, reviewAfter: REVIEW_MS, at });
		addWake(d, "startup", at);
	} else {
		d.s = { ...d.s, safetyRevision: nextRevision(d.s.safetyRevision), belongings: { kind: "uncertain", since: at, why: text("the program restarted", 100) } };
		d.s = { ...d.s, memory: invalidate(d.s.memory, "restart") };
		revokeInput(d, "restart");
		if (!wasStopped) addWake(d, "restart", at);
		addNote(d, "the program restarted; look before acting");
	}
}

/** A stored instant from an earlier boot means nothing now. Every review clock starts again from the new boot. */
const rebase = (a: Activity, at: Instant): Activity => ({
	...a,
	progressAt: at,
	state: a.state.kind === "active" ? { ...a.state, reviewAt: plus(at, REVIEW_MS) } : a.state.kind === "candidate-complete" ? { ...a.state, reviewAt: plus(at, REVIEW_MS) } : a.state,
});

function onScreen(d: Draft, value: Screen, e: Extract<SessionEvent, { kind: "visual" }>): void {
	const at = e.at;
	const previous = d.s.screen;
	if (value === previous) return;
	d.s = { ...d.s, screen: value };
	bumpSafety(d, "safety");
	addWake(d, "screen", at);
	addNote(d, `the screen is now ${value}`);
	if (value === "death") {
		d.s = { ...d.s, mode: "recovering", belongings: { kind: "uncertain", since: at, why: text("you died; check what you carry", 100) } };
		d.s = { ...d.s, memory: invalidate(d.s.memory, "death") };
		const prior = d.s.current === null ? undefined : d.s.activities[d.s.current];
		const evidence: Evidence = [{ kind: "pixels", observation: e.observation.id, region: "full" }];
		const where = prior === undefined ? "while exploring" : `while ${prior.purpose}`;
		const memory = applyPatch(d.s.memory, d.s.memory.revision, { add: [{ kind: "experience", text: text(`I died ${where}.`, 300), evidence, activity: prior?.id ?? null, invalidatedBy: [] }], supersede: [] }, e.observation.capturedAtUtc);
		if (memory.kind === "committed") d.s = { ...d.s, memory: memory.memory };
		if (prior !== undefined && (prior.state.kind === "active" || prior.state.kind === "candidate-complete")) {
			const goal = currentGoal(d.s, prior);
			if (goal !== undefined) setGoal(d, { ...goal, attempts: goal.attempts + 1, state: { kind: "suspended", why: text("died", 50) } });
			setActivity(d, { ...prior, state: { kind: "suspended", why: text("I died", 50), resumeWhen: text("after I respawn and check what I carry", 100) } });
		}
		startActivity(d, {
			origin: { kind: "self" },
			purpose: text("Recover after dying: respawn, then check surroundings and belongings.", 200),
			intention: text("Respawn, then look at the hotbar and the surroundings.", 200),
			visibleSuccess: text("I am alive in the world and know what I carry.", 200),
			returnTo: prior?.id ?? null,
			reviewAfter: REVIEW_MS,
			at,
		});
	} else if (value === "disconnect") {
		d.s = { ...d.s, mode: "disconnected", memory: invalidate(d.s.memory, "disconnect") };
	} else if (value === "play" && (previous === "death" || previous === "disconnect")) {
		d.s = { ...d.s, mode: "playing" };
	}
}

function onVisual(d: Draft, e: Extract<SessionEvent, { kind: "visual" }>): void {
	recordFrame(d, e.observation);
	const { signal } = e;
	const at = e.at;
	switch (signal.kind) {
		case "hud-change": {
			bumpSafety(d, "safety");
			addNote(d, `the HUD changed: suspected ${signal.suspected}`);
			addWake(d, "damage", at);
			const activity = d.s.current === null ? undefined : d.s.activities[d.s.current];
			const goal = activity === undefined ? undefined : currentGoal(d.s, activity);
			if (goal !== undefined && goal.state.kind === "active") {
				setGoal(d, { ...goal, attempts: goal.attempts + 1 });
				if (goal.attempts + 1 >= REPEATED_FAILURES) addWake(d, "repeated-failure", at);
			}
			return;
		}
		case "screen":
			return onScreen(d, signal.value, e);
		case "tracking-lost":
			addNote(d, "the tracked target left the picture");
			addWake(d, "tracking-lost", at);
			return;
		case "scene-change": {
			addNote(d, "the whole scene changed");
			if (d.s.belongings.kind === "uncertain") d.s = { ...d.s, memory: invalidate(d.s.memory, "relocation") };
			const activity = d.s.current === null ? undefined : d.s.activities[d.s.current];
			if (activity !== undefined) setActivity(d, { ...activity, progressAt: at });
			return;
		}
	}
}

function onAction(d: Draft, e: Extract<SessionEvent, { kind: "action" }>): void {
	const held = d.s.control.action;
	const incoming = e.state;
	const same = held !== null && actionIdOf(held) === e.action;
	const refinesUnknown = held?.kind === "terminal" && held.outcome.kind === "application-unknown" && incoming.kind === "terminal" && same;
	if (!same || (held.kind === "terminal" && !refinesUnknown)) return;
	setControl(d, { action: incoming });
	if (incoming.kind === "running") {
		const { intent } = incoming.action.proposal;
		setControl(d, { applied: keepLast([...d.s.control.applied, { action: incoming.action.id, kind: intent.kind, direction: intent.kind === "move" ? intent.direction : null, at: e.at }], MAX_APPLIED) });
		return;
	}
	if (incoming.kind !== "terminal") return;
	const { outcome, action } = incoming;
	const routine = action.path === "fast" && (outcome.kind === "expired" || outcome.kind === "superseded");
	addRecent(d, describeOutcome(action, outcome), !routine);
	const alert = outcome.kind === "condition-met" && outcome.condition.kind !== "screen-changed";
	if (outcome.kind === "condition-met" && outcome.condition.kind === "no-visible-progress") addWake(d, "no-progress", e.at);
	if (outcome.kind === "application-unknown") addNote(d, "an input's outcome is unknown; look before repeating it");
	if (action.path === "driver" || outcome.kind === "application-unknown" || alert) addWake(d, "action-ended", e.at);
}

function enqueueMessage(d: Draft, message: { id: MessageId; kind: "message" | "remember-request"; text: BoundedText }, at: Instant): void {
	if (d.s.inbox.some((m) => m.id === message.id)) return;
	d.s = { ...d.s, inbox: [...d.s.inbox, { ...message, at }] };
	if (message.kind === "remember-request") addCommitment(d, { kind: "standing", text: message.text }, message.id, null, at);
	bumpActivity(d);
	addWake(d, "message", at);
	addHistory(d, "heard", `${message.kind === "remember-request" ? "the owner asked me to remember: " : "the owner said: "}${message.text}`, at);
	addNote(d, `new message ${message.id}`);
}

function onOperator(d: Draft, command: OperatorCommand, at: Instant): void {
	switch (command.kind) {
		case "message":
		case "remember-request":
			return enqueueMessage(d, command, at);
		case "pause":
			d.s = { ...d.s, mode: "paused" };
			bumpSafety(d, "operator-stop");
			d.effects.unshift({ kind: "abort-decisions", why: "stop" });
			d.s = { ...d.s, inflight: { driver: null, fast: null } };
			return;
		case "stop":
			d.s = { ...d.s, mode: "stopped", wakes: [] };
			bumpSafety(d, "operator-stop");
			d.effects.unshift({ kind: "abort-decisions", why: "stop" });
			d.s = { ...d.s, inflight: { driver: null, fast: null } };
			return;
		case "resume":
			if (d.s.mode !== "paused") return;
			d.s = { ...d.s, mode: "recovering" };
			addWake(d, "restart", at);
			addNote(d, "resumed by the operator; look before acting");
			return;
	}
}

function settleMode(d: Draft): void {
	if ((d.s.mode === "starting" || d.s.mode === "recovering") && d.s.screen === "play") d.s = { ...d.s, mode: "playing" };
}

function intentOf(draft: NonNullable<Extract<DecisionReply, { kind: "intend" }>["intent"]>, activity: ActivityId, at: Instant, rev: PlayerSession["activityRevision"]): VisualIntent {
	return { ...draft, revision: rev, activity, validUntil: plus(at, Math.max(INTENT_TTL_MS, draft.reviewAfterMs + 5000)), reviewAt: plus(at, draft.reviewAfterMs) };
}

function applyReply(d: Draft, reply: DecisionReply, e: Extract<SessionEvent, { kind: "decision-returned" }>, action: AcceptedAction | null): void {
	const at = e.at;
	const observation = d.s.frames.used[e.basis.observation];
	if (reply.account !== undefined) {
		d.s = { ...d.s, account: text(reply.account, MAX_ACCOUNT) };
		addHistory(d, "account", reply.account, at);
	}
	switch (reply.kind) {
		case "act": {
			if (action === null) return;
			const previous = d.s.control.action;
			if (live(previous)) addRecent(d, describeOutcome(previous.action, { kind: "superseded", by: action.id }), previous.action.path !== "fast");
			d.s = { ...d.s, counters: { ...d.s.counters, action: d.s.counters.action + 1 } };
			setControl(d, { action: { kind: "proposed", action } });
			d.effects.push({ kind: "start-action", action });
			if (action.path === "fast") addFastStep(d, describeIntent(action.proposal.intent), at);
			else addHistory(d, "chose", `${describeIntent(action.proposal.intent)}: ${action.proposal.reason}`, at);
			const activity = d.s.activities[d.s.current!];
			if (activity !== undefined) setActivity(d, { ...activity, progressAt: at });
			applyMemory(d, reply.memory, e.basis.memoryRevision, observation, at);
			d.s = { ...d.s, failures: { ...d.s.failures, parse: 0 } };
			return;
		}
		case "intend": {
			const prior = d.s.current === null ? undefined : d.s.activities[d.s.current];
			const { activity: draft } = reply;
			if (prior !== undefined && draft.interrupt !== null) {
				const goal = currentGoal(d.s, prior);
				if (draft.interrupt.how === "suspend") {
					setActivity(d, { ...prior, state: { kind: "suspended", why: draft.interrupt.why, resumeWhen: draft.interrupt.resumeWhen } });
					if (goal !== undefined) setGoal(d, { ...goal, state: { kind: "suspended", why: draft.interrupt.why } });
				} else {
					setActivity(d, { ...prior, state: { kind: "abandoned", why: draft.interrupt.why } });
					if (goal !== undefined) setGoal(d, { ...goal, state: { kind: "failed", why: draft.interrupt.why } });
				}
				revokeInput(d, draft.origin.kind === "request" ? "request" : "mode");
			}
			const created = startActivity(d, {
				origin: draft.origin,
				purpose: draft.purpose,
				intention: draft.intention,
				visibleSuccess: draft.visibleSuccess,
				returnTo: prior !== undefined && draft.interrupt?.how === "suspend" ? prior.id : null,
				reviewAfter: draft.reviewAfterMs,
				at,
			});
			if (reply.intent !== null) setControl(d, { intent: intentOf(reply.intent, created.id, at, d.s.activityRevision) });
			if (draft.origin.kind === "request") {
				const { message } = draft.origin;
				d.s = { ...d.s, inbox: d.s.inbox.filter((m) => m.id !== message) };
			}
			if (reply.commitment !== null) addCommitment(d, reply.commitment, draft.origin.kind === "request" ? draft.origin.message : null, created.id, at);
			applyMemory(d, reply.memory, e.basis.memoryRevision, observation, at);
			return;
		}
		case "activity-update":
			return applyChange(d, reply, e);
		case "say": {
			if (reply.replyTo !== null) {
				const id = reply.replyTo;
				d.s = { ...d.s, inbox: d.s.inbox.filter((m) => m.id !== id) };
			}
			if (reply.commitment !== null) addCommitment(d, reply.commitment, reply.replyTo, d.s.current, at);
			const gone = new Set(reply.discharge);
			if (gone.size > 0) d.s = { ...d.s, commitments: d.s.commitments.filter((c) => !gone.has(c.id)) };
			d.effects.push({ kind: "say", replyTo: reply.replyTo, text: reply.text });
			addHistory(d, "said", reply.text, at);
			return;
		}
		case "wait": {
			const activity = d.s.current === null ? undefined : d.s.activities[d.s.current];
			if (activity !== undefined && (activity.state.kind === "active" || activity.state.kind === "candidate-complete")) setActivity(d, { ...activity, state: { ...activity.state, reviewAt: plus(at, reply.reviewAfterMs) } });
			addRecent(d, `waiting: ${reply.reason}`);
			return;
		}
		case "recall": {
			const found = select(d.s.memory, { activity: d.s.current, text: reply.query, recalled: [], budgetTokens: 400 });
			d.s = { ...d.s, recalled: found.entries.slice(0, 5).map((m) => m.id as MemoryId) };
			return;
		}
		case "consult":
			d.s = { ...d.s, escalations: keepLast([...d.s.escalations, { id: e.decision, question: reply.question, evidence: reply.evidence, at }], MAX_ESCALATIONS) };
			return;
		case "reflect":
			applyMemory(d, reply.memory, e.basis.memoryRevision, observation, at);
			return;
	}
}

function applyChange(d: Draft, reply: Extract<DecisionReply, { kind: "activity-update" }>, e: Extract<SessionEvent, { kind: "decision-returned" }>): void {
	const at = e.at;
	const activity = d.s.activities[reply.activity]!;
	const goal = currentGoal(d.s, activity);
	const { change } = reply;
	addHistory(d, "activity", `${change.kind}${"result" in change ? `: ${change.result}` : "note" in change ? `: ${change.note}` : "why" in change ? `: ${change.why}` : ""} (${activity.purpose})`, at);
	const frameEvidence: Evidence = [{ kind: "pixels", observation: e.basis.observation, region: "full" }];
	switch (change.kind) {
		case "progress":
			setActivity(d, { ...activity, progressAt: at });
			addRecent(d, `progress: ${change.note}`);
			return;
		case "candidate-complete":
			setActivity(d, { ...activity, state: { kind: "candidate-complete", result: change.result, observation: e.basis.observation, reviewAt: plus(at, REVIEW_MS) } });
			if (goal !== undefined) setGoal(d, { ...goal, state: { kind: "candidate-complete", evidence: frameEvidence } });
			bumpActivity(d);
			revokeInput(d, "mode");
			addWake(d, "candidate-complete", at);
			return;
		case "complete": {
			const evidence = reply.evidence.length === 0 ? frameEvidence : ([reply.evidence[0]!, ...reply.evidence.slice(1)] as Evidence);
			setActivity(d, { ...activity, state: { kind: "finished", result: change.result, evidence } });
			if (goal !== undefined) setGoal(d, { ...goal, state: { kind: "complete", evidence } });
			d.s = { ...d.s, current: d.s.current === activity.id ? null : d.s.current, commitments: d.s.commitments.filter((c) => c.activity !== activity.id) };
			bumpActivity(d);
			revokeInput(d, "mode");
			addWake(d, "activity-finished", at);
			if (activity.returnTo !== null) addNote(d, `${activity.returnTo} is suspended and can be resumed`);
			if (d.s.belongings.kind === "uncertain" && /recover/i.test(activity.purpose)) d.s = { ...d.s, belongings: { kind: "known" } };
			settleMode(d);
			return;
		}
		case "suspend":
			setActivity(d, { ...activity, state: { kind: "suspended", why: change.why, resumeWhen: change.resumeWhen } });
			if (goal !== undefined) setGoal(d, { ...goal, state: { kind: "suspended", why: change.why } });
			d.s = { ...d.s, current: null };
			bumpActivity(d);
			revokeInput(d, "mode");
			addWake(d, "activity-finished", at);
			return;
		case "resume": {
			const objective = goal?.objective ?? activity.purpose;
			setActivity(d, { ...activity, progressAt: at, state: { kind: "active", intention: objective, reviewAt: plus(at, REVIEW_MS) } });
			if (goal !== undefined) setGoal(d, { ...goal, state: { kind: "active", next: objective } });
			d.s = { ...d.s, current: activity.id };
			bumpActivity(d);
			if (change.intent !== null) setControl(d, { intent: intentOf(change.intent, activity.id, at, d.s.activityRevision) });
			return;
		}
		case "abandon":
			setActivity(d, { ...activity, state: { kind: "abandoned", why: change.why } });
			if (goal !== undefined) setGoal(d, { ...goal, state: { kind: "failed", why: change.why } });
			d.s = { ...d.s, current: d.s.current === activity.id ? null : d.s.current };
			bumpActivity(d);
			revokeInput(d, "mode");
			addWake(d, "activity-finished", at);
			return;
		case "revise": {
			const n = d.s.counters.goal + 1;
			d.s = { ...d.s, counters: { ...d.s.counters, goal: n } };
			const id: GoalId = mintId<"Goal">("g", n);
			if (goal !== undefined) setGoal(d, { ...goal, state: { kind: "suspended", why: text("revised", 20) } });
			setGoal(d, { id, parent: goal?.id ?? null, revision: nextRevision(d.s.activityRevision), objective: change.intention, visibleSuccess: change.visibleSuccess, state: { kind: "active", next: change.intention }, attempts: 0 });
			setActivity(d, { ...activity, goals: [...activity.goals, id], progressAt: at, state: { kind: "active", intention: change.intention, reviewAt: plus(at, change.reviewAfterMs) } });
			bumpActivity(d);
			if (change.intent !== null) setControl(d, { intent: intentOf(change.intent, activity.id, at, d.s.activityRevision) });
			return;
		}
	}
}

function onDecisionReturned(d: Draft, e: Extract<SessionEvent, { kind: "decision-returned" }>, limits: AdmissionLimits): void {
	const path = e.basis.path;
	const slot = path === "driver" ? d.s.inflight.driver : d.s.inflight.fast;
	if (slot === null || slot.decision !== e.decision) {
		addNote(d, "a late reply for a call that was no longer wanted was dropped");
		return;
	}
	d.s = { ...d.s, inflight: { ...d.s.inflight, [path === "driver" ? "driver" : "fast"]: null }, failures: { ...d.s.failures, calls: 0 } };
	const verdict = admit(e.reply, e.basis, { session: d.s, now: e.at, decision: e.decision, limits });
	if (verdict.kind === "rejected") {
		addRecent(d, `${e.reply.kind} reply not accepted (${verdict.reason}).`);
		const stale = verdict.reason === "stale-basis" || verdict.reason === "stale-frame" || verdict.reason === "stale-fence" || verdict.reason === "intervening-input";
		d.s = { ...d.s, failures: { ...d.s.failures, stale: d.s.failures.stale + (stale ? 1 : 0) } };
		if (path === "driver") addWake(d, "stale-reply", e.at);
		return;
	}
	d.s = { ...d.s, failures: { ...d.s.failures, stale: 0 } };
	applyReply(d, e.reply, e, verdict.action);
	settleMode(d);
}

/** A driver call is a review. The next one is due a full interval later, and the progress clock starts again. */
function markReviewed(d: Draft, at: Instant): void {
	const activity = d.s.current === null ? undefined : d.s.activities[d.s.current];
	if (activity !== undefined && (activity.state.kind === "active" || activity.state.kind === "candidate-complete")) {
		setActivity(d, { ...activity, progressAt: at, state: { ...activity.state, reviewAt: plus(at, REVIEW_MS) } });
	}
	const intent = d.s.control.intent;
	if (intent !== null) setControl(d, { intent: { ...intent, reviewAt: plus(at, intent.reviewAfterMs) } });
}

function onDecisionFailed(d: Draft, e: Extract<SessionEvent, { kind: "decision-failed" }>): void {
	const slot = e.path === "driver" ? d.s.inflight.driver : d.s.inflight.fast;
	if (slot === null || slot.decision !== e.decision) return;
	d.s = { ...d.s, inflight: { ...d.s.inflight, [e.path === "driver" ? "driver" : "fast"]: null }, failures: { ...d.s.failures, calls: d.s.failures.calls + 1 } };
	if (e.why === "aborted") return;
	if (e.path === "fast") {
		if (e.why === "refused") {
			addWake(d, "controller-asks", e.at);
			addNote(d, `the fast controller asks for help${e.detail === null ? "" : `: ${e.detail}`}`);
		}
		return;
	}
	if (e.path === "driver") {
		revokeInput(d, "decision-failed");
		addRecent(d, `the call failed (${e.why}); input was stopped.`);
		if (e.why === "parse") {
			d.s = { ...d.s, failures: { ...d.s.failures, parse: d.s.failures.parse + 1 } };
			addWake(d, "parse-failure", e.at);
			if (d.s.failures.parse >= REPEATED_FAILURES) {
				const activity = d.s.current === null ? undefined : d.s.activities[d.s.current];
				const goal = activity === undefined ? undefined : currentGoal(d.s, activity);
				if (goal !== undefined) setGoal(d, { ...goal, attempts: goal.attempts + 1 });
				addWake(d, "repeated-failure", e.at);
			}
		} else addWake(d, "review-due", e.at);
	}
}

function onConnection(d: Draft, e: Extract<SessionEvent, { kind: "connection" }>): void {
	const at = e.at;
	if (e.what === "frames") {
		if (e.state === "lost") {
			d.s = { ...d.s, connection: { ...d.s.connection, frames: "stalled" } };
			bumpSafety(d, "safety");
			addNote(d, "pictures stopped arriving");
		} else {
			d.s = { ...d.s, connection: { ...d.s.connection, frames: "flowing" } };
			addWake(d, "connection-restored", at);
			addNote(d, "pictures are arriving again");
		}
		return;
	}
	if (e.state === "lost") {
		d.s = { ...d.s, connection: { ...d.s.connection, bridge: "lost" }, mode: d.s.mode === "stopped" || d.s.mode === "paused" ? d.s.mode : "disconnected" };
		bumpSafety(d, "safety");
	} else {
		d.s = { ...d.s, connection: { ...d.s.connection, bridge: "up" }, mode: d.s.mode === "disconnected" ? "recovering" : d.s.mode };
		addWake(d, "connection-restored", at);
	}
}

/** Applies one event to a session. Pure: the same session and event always give the same transition. */
export function reduce(state: PlayerSession, event: SessionEvent, limits: AdmissionLimits = DEFAULT_LIMITS): Transition {
	const d: Draft = { s: { ...state, cursor: event.id }, effects: [], at: event.at };
	switch (event.kind) {
		case "boot":
			onBoot(d, event);
			break;
		case "visual":
			onVisual(d, event);
			break;
		case "action":
			onAction(d, event);
			break;
		case "message":
			enqueueMessage(d, event.message, event.at);
			break;
		case "activity-review-due": {
			addWake(d, "review-due", event.at);
			const activity = d.s.current === null ? undefined : d.s.activities[d.s.current];
			if (activity !== undefined && event.at - activity.progressAt >= REVIEW_MS) addWake(d, "no-progress", event.at);
			break;
		}
		case "decision-started": {
			const inflight = { decision: event.decision, startedAt: event.at, basis: event.basis };
			recordFrame(d, event.observation);
			d.s = { ...d.s, inflight: { ...d.s.inflight, [event.basis.path === "driver" ? "driver" : "fast"]: inflight }, counters: { ...d.s.counters, decision: d.s.counters.decision + 1 } };
			if (event.basis.path === "driver") {
				d.s = { ...d.s, wakes: [], notes: [], recalled: [], trail: keepLast([...d.s.trail, { image: event.observation.image, at: event.at, boot: d.s.bootCount }], MAX_TRAIL) };
				markReviewed(d, event.at);
			}
			break;
		}
		case "decision-returned":
			onDecisionReturned(d, event, limits);
			break;
		case "decision-failed":
			onDecisionFailed(d, event);
			break;
		case "connection":
			onConnection(d, event);
			break;
		case "budget":
			d.s = { ...d.s, budget: event.state };
			break;
		case "operator":
			onOperator(d, event.command, event.at);
			break;
		case "timer":
			if (event.timer === "summary-due") addWake(d, "summary-due", event.at);
			else if (d.s.control.intent !== null && d.s.control.intent.revision === event.intentRevision) {
				revokeInput(d, "mode");
				addWake(d, "intent-ended", event.at);
				addNote(d, "the visual intent expired; the controller stopped");
			}
			break;
		case "directive":
			d.s = { ...d.s, directives: keepLast([...d.s.directives, event.directive], MAX_DIRECTIVES) };
			addWake(d, "directive", event.at);
			break;
		case "plan-update": {
			const current = d.s.plan?.revision ?? revision(0);
			if (event.expected !== current) addNote(d, "a plan update was dropped because the plan changed while it was written");
			else d.s = { ...d.s, plan: { ...event.plan, revision: nextRevision(current), updatedAt: event.at } };
			addWake(d, "directive", event.at);
			break;
		}
		case "memory-patch": {
			applyMemory(d, event.patch, event.expected, event.observation === null ? undefined : d.s.frames.used[event.observation], event.at);
			break;
		}
	}
	return { state: d.s, effects: d.effects };
}

/** Rebuilds a session from its first state and its journal. Recovery and the replay tests both use it. */
export function replay(initial: PlayerSession, events: readonly SessionEvent[], limits: AdmissionLimits = DEFAULT_LIMITS): PlayerSession {
	return events.reduce((s, e) => reduce(s, e, limits).state, initial);
}

export const nextDecisionNumber = (s: PlayerSession): number => s.counters.decision + 1;
