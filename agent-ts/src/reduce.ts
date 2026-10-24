import { admit, staleReason } from "./admit.ts";
import { describeIntent, describeOutcome, describeRefusal, describeStatus } from "./describe.ts";
import type {
	AcceptedAction,
	ActionMode,
	ActionOutcome,
	ActionProposal,
	ActionState,
	AgentProfile,
	AgentSession,
	CancelReason,
	ChatState,
	ControllerPath,
	DecisionBasis,
	Effect,
	Notice,
	ObservationMeta,
	OperatorCommand,
	Rejection,
	SessionEvent,
	Transition,
	VisualSignal,
} from "../../sandbox/src/bridge/domain.ts";
import { type InputSlot, isLive, isWorldPath, liveActions, slotOf, slotOfBasis } from "../../sandbox/src/bridge/domain.ts";
import type { ChatArrival } from "../../sandbox/src/bridge/chat.ts";
import { isAhead } from "../../sandbox/src/bridge/chat.ts";
import type { ActionId, BootId, DecisionId, Instant, ObservationId, SessionId } from "../../sandbox/src/bridge/ids.ts";
import { chatSendId, eventId, fence, instant, nextFence, nextRevision, plus, revision } from "../../sandbox/src/bridge/ids.ts";
import { initialScreen, isGameScreen, isGuiScreen, unreportedScreen } from "../../sandbox/src/bridge/screen.ts";

export type ReduceConfig = {
	/** The notes are shown again every this many agent turns. 0 turns the reminder off. */
	reminderEvery: number;
};

export const DEFAULT_REDUCE: ReduceConfig = { reminderEvery: 20 };

const MAX_RECENT = 12;

const MAX_APPLIED = 8;

const MAX_FRAMES = 16;

const MAX_CLAIMS = 50;

const MAX_GUI_RECENT = 6;

const MAX_MIND_ACTIONS = 4;

const FAILURES_BEFORE_REPORT = 3;

const NO_INFLIGHT: AgentSession["inflight"] = { instinct: null, movement: null, gui: null, review: null };

const NO_FAILURES: AgentSession["failures"] = { calls: 0, reported: false };

export function initialSession(id: SessionId, profile: AgentProfile): AgentSession {
	return {
		id,
		mode: "starting",
		profile,
		boot: null,
		bootCount: 0,
		capabilities: [],
		cursor: eventId(0),
		safetyRevision: revision(0),
		control: { bridgeSession: null, fence: fence(1), owner: "none", actionMode: "careful", instruction: null, gui: { instruction: null, recent: [] }, hold: null, pulse: null, applied: [], steps: { count: 0, since: instant(0) } },
		screen: initialScreen(),
		frames: { latest: null, used: {} },
		notes: { text: null, revision: revision(0) },
		turns: { total: 0, sinceReminder: 0 },
		inflight: NO_INFLIGHT,
		recent: [],
		failures: NO_FAILURES,
		connection: { frames: "flowing", bridge: "up" },
		budget: "ok",
		lastDamageAt: null,
		claims: [],
		chat: { cursor: null, undelivered: [], outbox: [] },
		compactions: 0,
		counters: { action: 0, decision: 0, instruction: 0 },
	};
}

const keepLast = <T>(items: readonly T[], n: number): T[] => (items.length > n ? items.slice(items.length - n) : [...items]);

const actionIdOf = (s: ActionState): ActionId => (s.kind === "terminal" ? s.id : s.action.id);

const SLOTS: readonly InputSlot[] = ["hold", "pulse"];

const terminal = (action: AcceptedAction, outcome: ActionOutcome): ActionState => ({ kind: "terminal", id: action.id, action, outcome });

/** Ends what still runs in a slot with this outcome, in the state and in the recent outcomes. */
function endSlot(d: Draft, slot: InputSlot, outcome: ActionOutcome): void {
	const running = d.s.control[slot];

	if (!isLive(running)) return;
	addRecent(d, describeOutcome(running.action, outcome));
	setControl(d, { [slot]: terminal(running.action, outcome) });
}

type Draft = { s: AgentSession; effects: Effect[]; at: Instant; config: ReduceConfig };

const notify = (d: Draft, urgent: boolean, body: string, frame: Notice["frame"] = true): void => {
	const notice: Notice = { urgent, text: body, frame };
	d.effects.push({ kind: "notify", notice });
};

const addRecent = (d: Draft, line: string): void => {
	d.s = { ...d.s, recent: keepLast([...d.s.recent, line], MAX_RECENT) };
};

const setControl = (d: Draft, patch: Partial<AgentSession["control"]>): void => {
	d.s = { ...d.s, control: { ...d.s.control, ...patch } };
};

/** What every notice to the mind ends with: the action mode, read from the reducer's one value, then the screen. */
const statusText = (d: Draft): string => describeStatus(d.s);

/** Ends the authority of every earlier input: a new generation, the running action cancelled. The instruction goes too unless it is kept. */
function revokeInput(d: Draft, reason: CancelReason, keepInstruction = false): void {
	const next = nextFence(d.s.control.fence);

	for (const slot of SLOTS) endSlot(d, slot, { kind: "cancelled", reason });
	setControl(d, { fence: next });

	if (!keepInstruction) setControl(d, { instruction: null, owner: d.s.control.owner === "movement" ? "none" : d.s.control.owner });
	d.effects.push({ kind: "revoke", fence: next, reason });
}

function bumpSafety(d: Draft, reason: CancelReason, keepInstruction = false): void {
	d.s = { ...d.s, safetyRevision: nextRevision(d.s.safetyRevision) };
	revokeInput(d, reason, keepInstruction);
}

function recordFrame(d: Draft, observation: ObservationMeta): void {
	const used: Record<ObservationId, ObservationMeta> = { ...d.s.frames.used, [observation.id]: observation };
	const metas = Object.values(used);

	if (metas.length > MAX_FRAMES) {
		const oldest = [...metas].sort((a, b) => a.receivedAt - b.receivedAt);

		for (const m of oldest.slice(0, metas.length - MAX_FRAMES)) delete used[m.id];
	}

	d.s = { ...d.s, frames: { latest: observation, used } };
}

function onBoot(d: Draft, e: Extract<SessionEvent, { kind: "boot" }>): void {
	const first = d.s.boot === null;
	const wasHeld = d.s.mode === "stopped" || d.s.mode === "paused";
	d.s = {
		...d.s,
		boot: e.boot,
		bootCount: d.s.bootCount + 1,
		capabilities: e.capabilities,
		screen: e.screenReported === false ? unreportedScreen() : (e.screen ?? d.s.screen),
		frames: { latest: null, used: {} },
		inflight: NO_INFLIGHT,
		connection: { frames: "flowing", bridge: "up" },
		failures: NO_FAILURES,
		lastDamageAt: null,
		mode: wasHeld ? d.s.mode : first ? "playing" : "recovering",
	};

	for (const slot of SLOTS) {
		const running = d.s.control[slot];

		if (isLive(running)) endSlot(d, slot, { kind: "application-unknown", command: running.kind === "proposed" ? null : running.command });
	}

	setControl(d, { applied: [], bridgeSession: e.bridge, instruction: null, owner: isGuiScreen(d.s.screen.kind) ? "gui" : "none", gui: { instruction: null, recent: [] }, steps: { count: 0, since: d.at }, actionMode: first ? (e.actionMode ?? "careful") : d.s.control.actionMode });

	if (first) {
		const opening = e.opening ? `${e.opening}\n\n` : "";
		notify(d, false, `${opening}The game has started. You are ${d.s.profile.name}.\n${statusText(d)}`);

		return;
	}

	d.s = { ...d.s, safetyRevision: nextRevision(d.s.safetyRevision) };
	revokeInput(d, "restart");

	if (!wasHeld) notify(d, true, `You were restarted. Any input that was running has an unknown outcome and every movement instruction is gone. Look at the picture before you act. Your notes are unchanged.\n${statusText(d)}`);
}

function onVisual(d: Draft, e: Extract<SessionEvent, { kind: "visual" }>): void {
	const before = d.s.screen.kind;
	recordFrame(d, e.observation);
	d.s = { ...d.s, screen: e.screen };
	const signal: VisualSignal = e.signal;

	switch (signal.kind) {
		case "damage": {
			const { instruction } = d.s.control;
			d.s = { ...d.s, lastDamageAt: d.at };

			if (instruction !== null) {
				const lost = (waiting: { from: number } | null) => ({ from: waiting?.from ?? signal.from, to: signal.to });
				const review = d.s.control.actionMode === "cruise" ? lost(instruction.pendingReviewDamage) : null;
				setControl(d, { instruction: { ...instruction, pendingDamage: lost(instruction.pendingDamage), pendingReviewDamage: review } });
			}

			const movement = instruction === null ? "There is no movement instruction." : "Your movement instruction stands, and the movement controller is told of the drop on its next request.";
			notify(d, true, `Your health dropped from ${signal.from} to ${signal.to}. Nothing was stopped: input that was running keeps running. ${movement} The newest picture is attached; look at what hurt you and decide whether to change course.\n${statusText(d)}`);

			return;
		}

		case "death":
			bumpSafety(d, "safety");
			d.s = { ...d.s, mode: "recovering", lastDamageAt: d.at };
			setControl(d, { owner: "none" });
			notify(d, true, `You died. What I saw: ${signal.seen}. The client respawns you by itself. Where you are and what you carry are now uncertain until you look. Every movement instruction is gone.\n${statusText(d)}`);

			return;
		case "screen": {
			if (signal.value === before) return;

			if (isGameScreen(signal.value)) {
				const wasGui = d.s.control.owner === "gui";
				const resumes = d.s.control.instruction !== null;
				const did = d.s.control.gui.recent;
				setControl(d, { owner: resumes ? "movement" : "none" });

				if (d.s.mode === "recovering" || d.s.mode === "disconnected") d.s = { ...d.s, mode: "playing" };

				if (wasGui) {
					d.s = { ...d.s, inflight: { ...d.s.inflight, gui: null } };
					const actions = did.length === 0 ? "" : ` The GUI controller did: ${did.slice(-3).join(" ")}`;
					notify(d, false, `The screen is back to the game.${actions}${resumes ? " Movement continues with your instruction." : ""}\n${statusText(d)}`);
				}

				return;
			}

			bumpSafety(d, "safety", true);

			if (signal.value === "death" || signal.value === "disconnect") {
				if (signal.value === "disconnect") d.s = { ...d.s, mode: "disconnected" };
				setControl(d, { owner: "none" });
				notify(d, true, `The screen is now ${signal.value}.\n${statusText(d)}`);

				return;
			}

			setControl(d, { owner: "gui", gui: { ...d.s.control.gui, instruction: d.s.control.gui.instruction ?? d.s.control.instruction?.text ?? null } });
			notify(d, true, `The screen is now ${signal.value}${d.s.screen.title === null ? "" : ` "${d.s.screen.title}"`}. The movement controller is paused and the GUI controller has the input.\n${statusText(d)}`);

			return;
		}

		case "tracking-lost":
			notify(d, false, "The movement controller lost sight of the target it was following. Look at the picture and give a new instruction if it matters.");

			return;
		case "scene-change":
			return;
	}
}

function onAction(d: Draft, e: Extract<SessionEvent, { kind: "action" }>): void {
	const slot = SLOTS.find((s) => {
		const held = d.s.control[s];

		return held !== null && actionIdOf(held) === e.action;
	});

	const held = slot === undefined ? null : d.s.control[slot];
	const incoming = e.state;
	const refinesUnknown = held?.kind === "terminal" && held.outcome.kind === "application-unknown" && incoming.kind === "terminal";

	if (slot === undefined || held === null || (held.kind === "terminal" && !refinesUnknown)) return;
	setControl(d, { [slot]: incoming });

	if (incoming.kind === "running") {
		const { intent } = incoming.action.proposal;
		setControl(d, { applied: keepLast([...d.s.control.applied, { action: incoming.action.id, kind: intent.kind, direction: intent.kind === "move" || intent.kind === "drive" ? intent.direction : null, at: e.at }], MAX_APPLIED) });

		if (isWorldPath(incoming.action.path)) setControl(d, { steps: { ...d.s.control.steps, count: d.s.control.steps.count + 1 } });

		return;
	}

	if (incoming.kind !== "terminal") return;
	const { outcome, action } = incoming;
	const line = describeOutcome(action, outcome);

	if (action.path === "gui") setControl(d, { gui: { ...d.s.control.gui, recent: keepLast([...d.s.control.gui.recent, line], MAX_GUI_RECENT) } });

	if (isWorldPath(action.path) && (outcome.kind === "expired" || outcome.kind === "superseded")) return;
	addRecent(d, line);

	if (action.path === "direct") tellController(d, line);

	if (outcome.kind === "application-unknown") notify(d, true, `I could not confirm that this was applied: ${line}\n${statusText(d)}`);
	else if (action.path === "direct" && outcome.kind !== "superseded" && action.proposal.quietCompletion !== true) notify(d, false, `Your action finished. ${line}\n${statusText(d)}`, { afterAction: action.id });
}

/** The mind acted on its own: the instruction's controller is told once, in its next request. The instruction stands. */
function tellController(d: Draft, line: string): void {
	const { instruction } = d.s.control;

	if (instruction === null) return;
	setControl(d, { instruction: { ...instruction, pendingMindActions: keepLast([...instruction.pendingMindActions, line], MAX_MIND_ACTIONS) } });
}

const setChat = (d: Draft, patch: Partial<ChatState>): void => {
	d.s = { ...d.s, chat: { ...d.s.chat, ...patch } };
};

/** A chat arrival the session has not yet taken is journaled, and goes to the conversation unless it is the agent's own message. */
function onChat(d: Draft, arrival: ChatArrival): void {
	const { cursor, undelivered } = d.s.chat;

	if (!isAhead(cursor, arrival.boot, arrival.seq)) return;
	const next = { boot: arrival.boot, seq: arrival.seq };

	if (arrival.own) {
		setChat(d, { cursor: next });

		return;
	}

	setChat(d, { cursor: next, undelivered: [...undelivered, arrival] });
	d.effects.push({ kind: "deliver-chat", arrival });
}

/** The cursor jumps to a position past it. A position it already passed changes nothing. */
function onChatJump(d: Draft, boot: BootId, after: number): void {
	if (isAhead(d.s.chat.cursor, boot, after)) setChat(d, { cursor: { boot, seq: after } });
}

const sameArrival = (a: Pick<ChatArrival, "boot" | "seq">, b: Pick<ChatArrival, "boot" | "seq">): boolean => a.boot === b.boot && a.seq === b.seq;

/** Said to the model when a send is not confirmed. */
const unsentNotice = (said: string, why: string): string => `Your message "${said}" was not confirmed sent to game chat: ${why}. It may or may not have appeared.`;

function onSayFailed(d: Draft, e: Extract<SessionEvent, { kind: "say-failed" }>): void {
	const unsent = d.s.chat.outbox.find((m) => m.id === e.send);

	if (unsent === undefined) return;
	setChat(d, { outbox: d.s.chat.outbox.filter((m) => m.id !== e.send) });

	if (e.notify) notify(d, false, unsentNotice(unsent.text, e.why), false);
}

function onOperator(d: Draft, command: OperatorCommand): void {
	switch (command.kind) {
		case "pause":
		case "stop":
			d.s = { ...d.s, mode: command.kind === "pause" ? "paused" : "stopped" };
			bumpSafety(d, "operator-stop");
			d.effects.unshift({ kind: "abort-decisions", why: "stop" });
			d.s = { ...d.s, inflight: NO_INFLIGHT };

			return;
		case "resume":
			if (d.s.mode !== "paused") return;
			d.s = { ...d.s, mode: "recovering" };
			notify(d, true, `You were resumed after a pause.\n${statusText(d)}`);

			return;
	}
}

/**
 * Puts an admitted action into its slot. A new hold replaces the hold and a new pulse the pulse. A stop, or an action from another path
 * than what runs, ends both slots: a direct action suspends delegation, and the GUI controller takes over from movement.
 */
function startAction(d: Draft, action: AcceptedAction): void {
	if (d.s.mode === "recovering" && action.path === "direct") d.s = { ...d.s, mode: "playing" };
	const slot = slotOf(action.proposal.intent);
	const superseded: ActionOutcome = { kind: "superseded", by: action.id };
	const endsBoth = action.proposal.intent.kind === "stop" || liveActions(d.s.control).some((running) => running.action.path !== action.path);
	const ends = endsBoth ? SLOTS : [slot];
	const previous = d.s.control[slot];

	if (isLive(previous)) addRecent(d, describeOutcome(previous.action, superseded));

	if (endsBoth) endSlot(d, slot === "hold" ? "pulse" : "hold", superseded);
	d.s = { ...d.s, counters: { ...d.s.counters, action: d.s.counters.action + 1 } };
	setControl(d, { [slot]: { kind: "proposed", action } });
	d.effects.push({ kind: "start-action", action, ends });
}

function basisFor(d: Draft, observation: ObservationMeta, path: DecisionBasis["path"]): DecisionBasis {
	const { control } = d.s;

	return { observation: observation.id, safetyRevision: d.s.safetyRevision, instructionRevision: control.instruction?.revision ?? null, fence: control.fence, path, actionMode: control.actionMode };
}

const refused = (d: Draft, path: DecisionBasis["path"], proposal: ActionProposal | null, reason: Rejection, decision: DecisionId | null, basedOn: ObservationId | null): void => {
	d.effects.push({ kind: "refused", path, proposal, reason, decision, basedOn, at: d.at });
};

/**
 * The one gate for a reply of any kind. The reply counts only if its request is the one the session waits for on that path and the
 * identity recorded when it started is still current. The call is over either way, so its slot is cleared. A reply that does not count is
 * recorded as refused and changes nothing else. Returns the basis the request was recorded under, or null.
 */
function takeReply(d: Draft, decision: DecisionId, path: ControllerPath, proposal: ActionProposal | null): DecisionBasis | null {
	const slot = d.s.inflight[path];
	const decidedBy = path === "review" ? "movement" : path;

	if (slot?.decision !== decision) {
		refused(d, decidedBy, proposal, "stale-basis", decision, null);

		return null;
	}

	d.s = { ...d.s, inflight: { ...d.s.inflight, [path]: null } };
	const stale = staleReason(slot.basis, d.s);

	if (stale === null) return slot.basis;
	refused(d, decidedBy, proposal, stale, decision, slot.basis.observation);

	return null;
}

function onDirect(d: Draft, e: Extract<SessionEvent, { kind: "direct" }>): void {
	recordFrame(d, e.observation);
	const verdict = admit(e.proposal, basisFor(d, e.observation, "direct"), d.s, d.at, null);
	verdict.match({
		ok: (action) => startAction(d, action),
		err: (refusal) => {
			refused(d, "direct", e.proposal, refusal.reason, null, e.observation.id);
			notify(d, false, `Your action was not applied: ${describeIntent(e.proposal.intent)}. It was refused because ${describeRefusal(refusal.reason)}.`, false);
		},
	});
}

function onInstruction(d: Draft, e: Extract<SessionEvent, { kind: "instruction" }>): void {
	const { instruction } = e;

	if (instruction === null) {
		revokeInput(d, "request");
		setControl(d, { instruction: null, owner: "none" });

		return;
	}

	revokeInput(d, "request", true);

	if (d.s.mode === "recovering") d.s = { ...d.s, mode: "playing" };
	const n = d.s.counters.instruction + 1;
	d.s = { ...d.s, counters: { ...d.s.counters, instruction: n } };
	const inGame = isGameScreen(d.s.screen.kind);
	setControl(d, {
		instruction: { text: instruction.text, pendingDamage: null, pendingReviewDamage: null, pendingMindActions: [], anchor: instruction.anchor, revision: revision(n), startedAt: d.at, validUntil: plus(d.at, instruction.ttlMs), progressWindowMs: instruction.progressWindowMs },
		owner: inGame && d.s.mode !== "disconnected" ? "movement" : d.s.control.owner,
		steps: { count: 0, since: d.at },
	});
}

function onDecisionReturned(d: Draft, e: Extract<SessionEvent, { kind: "decision-returned" }>): void {
	const basis = takeReply(d, e.decision, e.path, e.proposal);

	if (basis === null) return;
	d.s = { ...d.s, failures: NO_FAILURES };
	const verdict = admit(e.proposal, basis, d.s, d.at, e.decision);
	verdict.match({
		ok: (action) => startAction(d, action),
		err: (refusal) => {
			refused(d, e.path, e.proposal, refusal.reason, e.decision, basis.observation);
			addRecent(d, `${e.path} controller: ${describeIntent(e.proposal.intent)} not accepted (${refusal.reason}).`);
		},
	});
}

function onDecisionFailed(d: Draft, e: Extract<SessionEvent, { kind: "decision-failed" }>): void {
	if (takeReply(d, e.decision, e.path, null) === null || e.path === "review") return;
	d.s = { ...d.s, failures: { ...d.s.failures, calls: d.s.failures.calls + 1 } };

	if (e.why === "aborted" || d.s.failures.calls < FAILURES_BEFORE_REPORT) return;
	const why = `${e.why}${e.detail === null ? "" : `: ${e.detail}`}`;

	if (e.path === "instinct") {
		instinctStalled(d, why);

		return;
	}

	if (e.path === "gui") {
		setControl(d, { owner: d.s.control.instruction !== null && isGameScreen(d.s.screen.kind) ? "movement" : "none" });
		notify(d, true, `The GUI controller keeps failing (${why}). It let go of the input. The screen is still ${d.s.screen.kind}; take over yourself with the press tool, or hand it back with the gui tool.\n${statusText(d)}`);
	} else {
		revokeInput(d, "decision-failed");
		notify(d, true, `The movement controller keeps failing (${why}). I stopped movement and cleared your instruction. Set a new one when you want to move again.\n${statusText(d)}`);
	}

	d.s = { ...d.s, failures: NO_FAILURES };
}

/**
 * Instinct kept failing in cruise. The drive is no longer renewed, so its keys let go when the lease that is out ends; no fence moves and
 * the instruction stands. The ended drive stays in the hold slot, so the next request and the notice say what it was. The mind is told
 * once per streak. Instinct keeps trying under the backoff, and its next admitted answer drives again.
 */
function instinctStalled(d: Draft, why: string): void {
	if (d.s.failures.reported) return;
	d.s = { ...d.s, failures: { ...d.s.failures, reported: true } };
	const { hold, instruction } = d.s.control;
	const drive = isLive(hold) && hold.action.proposal.intent.kind === "drive" ? hold.action : null;

	if (drive !== null) {
		const reason: CancelReason = "decision-failed";
		endSlot(d, "hold", { kind: "cancelled", reason });
		d.effects.push({ kind: "stop-renewing", action: drive.id, reason });
	}

	const driving = drive === null ? "Nothing was being driven." : `The drive (${describeIntent(drive.proposal.intent)}) is no longer renewed, so you stop within a moment.`;
	const standing = instruction === null ? "" : ` Your instruction "${instruction.text}" still stands and instinct keeps trying; its next answer drives again. Stop or replace the instruction if you want something else.`;
	notify(d, true, `Instinct keeps failing (${why}). ${driving}${standing}\n${statusText(d)}`);
}

function onHandBack(d: Draft, e: Extract<SessionEvent, { kind: "hand-back" }>): void {
	if (takeReply(d, e.decision, e.path ?? "movement", null) === null) return;

	if (e.reason === "not-movement") {
		revokeInput(d, "mode", true);
		setControl(d, { owner: "gui", gui: { ...d.s.control.gui, instruction: d.s.control.instruction?.text ?? d.s.control.gui.instruction } });
		notify(d, false, `The movement controller said this is not a movement situation (${e.why}). The GUI controller was asked to look at the screen. Movement is paused.\n${statusText(d)}`);

		return;
	}

	revokeInput(d, "mode");
	notify(d, true, `The movement controller handed back: ${e.why}. It is stopped until you give a new instruction.\n${statusText(d)}`);
}

/**
 * Switches the action mode. A switch to the mode in force changes nothing. Otherwise `actionMode` takes the new value and the failure streak
 * starts again, since it counted another path's calls. When the game screen is shown and the GUI controller does not own the input, the
 * input is revoked as a new instruction revokes it: the fence moves and both slots end, so no request that started under the old mode can
 * be applied. The instruction stands whole. Under the GUI controller only the mode changes, and the new mode's path follows the instruction
 * when the game screen returns. The shell is asked to abort the calls of the world's paths, which only saves their cost.
 */
function changeMode(d: Draft, mode: ActionMode): boolean {
	if (d.s.control.actionMode === mode) return false;
	setControl(d, { actionMode: mode });
	d.s = { ...d.s, failures: NO_FAILURES };
	const { control, screen } = d.s;

	if (control.instruction !== null && control.owner !== "gui" && isGameScreen(screen.kind)) revokeInput(d, "mode", true);
	d.effects.push({ kind: "abort-decisions", why: "mode" });

	return true;
}

function onMovementSwitch(d: Draft, e: Extract<SessionEvent, { kind: "movement-switch" }>): void {
	if (takeReply(d, e.decision, e.mode === "cruise" ? "movement" : "review", null) === null) return;

	if (!changeMode(d, e.mode)) return;
	const standing = d.s.control.instruction === null ? "" : ` Your instruction "${d.s.control.instruction.text}" stands.`;
	notify(d, false, `Movement switched to ${e.mode}: "${e.why}".${standing}\n${statusText(d)}`);
}

/**
 * A result of the GUI controller whose request the session no longer waits for or acts under, most often because its screen closed while it
 * worked. It is refused like any late reply and changes nothing about who holds the input; the mind is told what it reported, once.
 */
function onLateGuiResult(d: Draft, e: Extract<SessionEvent, { kind: "gui-finished" }>): void {
	notify(d, false, `A late result from the GUI controller, which ended after its turn at the screen was over: it ${e.ok ? "finished" : "gave up"}. It reported: ${e.outcome}\n${statusText(d)}`, false);
}

function onGuiFinished(d: Draft, e: Extract<SessionEvent, { kind: "gui-finished" }>): void {
	if (takeReply(d, e.decision, "gui", null) === null) {
		onLateGuiResult(d, e);

		return;
	}

	const owner = d.s.control.instruction !== null && isGameScreen(d.s.screen.kind) ? "movement" : "none";
	setControl(d, { owner, gui: { ...d.s.control.gui, recent: keepLast([...d.s.control.gui.recent, e.outcome], MAX_GUI_RECENT) } });
	notify(d, false, `The GUI controller ${e.ok ? "finished" : "gave up"}: ${e.outcome}\n${statusText(d)}`);
}

function onSay(d: Draft, e: Extract<SessionEvent, { kind: "say" }>): void {
	const id = chatSendId(`say-${e.id}`);
	setChat(d, { outbox: [...d.s.chat.outbox, { id, text: e.text }] });
	d.effects.push({ kind: "say", id, text: e.text });

	if (!e.claim) return;
	d.s = { ...d.s, claims: keepLast([...d.s.claims, { text: e.text, at: d.at }], MAX_CLAIMS) };
	d.effects.push({ kind: "claim", text: e.text });
}

function onTurn(d: Draft): void {
	const turns = { total: d.s.turns.total + 1, sinceReminder: d.s.turns.sinceReminder + 1 };
	d.s = { ...d.s, turns };
	const every = d.config.reminderEvery;

	if (every <= 0 || turns.sinceReminder < every) return;
	d.s = { ...d.s, turns: { ...turns, sinceReminder: 0 } };

	if (d.s.notes.text !== null) notify(d, false, `A reminder of what you are keeping track of.\n${notesPage(d.s)}`, false);
}

/** The notes, word for word. A reminder event and every compaction summary show them this way. */
export const notesPage = (s: AgentSession): string => (s.notes.text === null ? "Your notes are empty." : `Your notes (revision ${s.notes.revision}), unchanged:\n${s.notes.text}`);

function onTimer(d: Draft, e: Extract<SessionEvent, { kind: "timer" }>): void {
	const { instruction } = d.s.control;

	if (instruction === null || instruction.revision !== e.instructionRevision) return;
	const seconds = Math.round((d.at - instruction.startedAt) / 1000);

	if (e.timer === "instruction-expired") {
		const steps = d.s.control.steps.count;
		revokeInput(d, "mode");
		notify(d, false, `Your movement instruction "${instruction.text}" ended after ${seconds} s, its time limit. The movement controller took ${steps} steps. Movement is stopped. Look at the picture and decide.\n${statusText(d)}`);

		return;
	}

	notify(d, true, `Nothing in the picture has visibly changed for ${Math.round(instruction.progressWindowMs / 1000)} s while the movement controller followed "${instruction.text}" (${d.s.control.steps.count} steps in ${seconds} s). It may be stuck or already there.\n${statusText(d)}`);
}

function onMindObserve(d: Draft, e: Extract<SessionEvent, { kind: "mind-observe" }>): void {
	const instruction = d.s.control.instruction;

	if (instruction === null || instruction.revision !== e.instructionRevision) return;
	recordFrame(d, e.observation);
	const recent = d.s.recent.length === 0 ? "None." : d.s.recent.join("\n");
	const notice: Notice = { urgent: false, text: `Periodic observation while the movement instruction remains active. Current instruction: "${instruction.text}". Recent outcomes:\n${recent}\n${statusText(d)}`, frame: true, onlyIfIdle: true, observation: { id: e.observation.id, instructionRevision: e.instructionRevision } };
	d.effects.push({ kind: "notify", notice });
}

function onMindIdle(d: Draft, e: Extract<SessionEvent, { kind: "mind-idle" }>): void {
	const seconds = Math.round(e.idleMs / 1000);
	const why = e.scheduled ? `You asked to reconsider after ${seconds} s.` : `Nothing has reached you for ${seconds} s.`;
	const notice: Notice = { urgent: false, text: `${why} No instruction or input is running. This is a turn to look at the picture and decide what to do next.\n${statusText(d)}`, frame: true, onlyIfIdle: true };
	d.effects.push({ kind: "notify", notice });
}

function onConnection(d: Draft, e: Extract<SessionEvent, { kind: "connection" }>): void {
	if (e.what === "frames") {
		if (e.state === "lost") {
			d.s = { ...d.s, connection: { ...d.s.connection, frames: "stalled" } };
			bumpSafety(d, "safety");
			notify(d, true, "Pictures stopped arriving. I stopped all input and cleared your movement instruction. Nothing can be seen until they return.", false);
		} else {
			d.s = { ...d.s, connection: { ...d.s.connection, frames: "flowing" } };
			notify(d, false, "Pictures are arriving again. Look before you act.");
		}

		return;
	}

	if (e.state === "lost") {
		d.s = { ...d.s, connection: { ...d.s.connection, bridge: "lost" }, mode: d.s.mode === "stopped" || d.s.mode === "paused" ? d.s.mode : "disconnected" };
		bumpSafety(d, "safety");
		notify(d, true, "The connection to the game was lost. I stopped all input.", false);
	} else {
		d.s = { ...d.s, connection: { ...d.s.connection, bridge: "up" }, mode: d.s.mode === "disconnected" ? "recovering" : d.s.mode };
		notify(d, false, "The connection to the game is back. Look before you act.");
	}
}

/** Applies one event to a session. Pure: the same session and event always give the same transition. */
export function reduce(state: AgentSession, event: SessionEvent, config: ReduceConfig = DEFAULT_REDUCE): Transition {
	const d: Draft = { s: { ...state, cursor: event.id }, effects: [], at: event.at, config };

	switch (event.kind) {
		case "boot":
			onBoot(d, event);
			break;
		case "visual":
			onVisual(d, event);
			break;
		case "screen":
			if (event.screen.kind === d.s.screen.kind) d.s = { ...d.s, screen: event.screen };
			break;
		case "action":
			onAction(d, event);
			break;
		case "chat":
			onChat(d, event.arrival);
			break;
		case "chat-start":
		case "chat-gap":
			onChatJump(d, event.boot, event.after);
			break;
		case "chat-delivered":
			setChat(d, { undelivered: d.s.chat.undelivered.filter((a) => !sameArrival(a, event)) });
			break;
		case "said":
			setChat(d, { outbox: d.s.chat.outbox.filter((m) => m.id !== event.send) });
			break;
		case "say-failed":
			onSayFailed(d, event);
			break;
		case "operator":
			onOperator(d, event.command);
			break;
		case "notes":
			d.s = { ...d.s, notes: { text: event.text, revision: nextRevision(d.s.notes.revision) }, turns: { ...d.s.turns, sinceReminder: 0 } };
			break;
		case "say":
			onSay(d, event);
			break;

		case "instruction":
			onInstruction(d, event);
			break;
		case "gui-handoff":
			revokeInput(d, "request", true);
			setControl(d, { owner: "gui", gui: { ...d.s.control.gui, instruction: event.instruction ?? d.s.control.gui.instruction } });
			break;
		case "gui-finished":
			onGuiFinished(d, event);
			break;

		case "direct":
			onDirect(d, event);
			break;
		case "decision-started": {
			const inflight = { decision: event.decision, startedAt: event.at, basis: event.basis };
			recordFrame(d, event.observation);
			const { instruction } = d.s.control;

			const slot = slotOfBasis(event.basis);

			if ((slot === "instinct" || slot === "movement") && instruction !== null) setControl(d, { instruction: { ...instruction, pendingDamage: null, pendingMindActions: [] } });

			if (slot === "review" && instruction !== null) setControl(d, { instruction: { ...instruction, pendingReviewDamage: null } });
			d.s = { ...d.s, inflight: { ...d.s.inflight, [slot]: inflight }, counters: { ...d.s.counters, decision: d.s.counters.decision + 1 } };
			break;
		}

		case "decision-returned":
			onDecisionReturned(d, event);
			break;
		case "decision-failed":
			onDecisionFailed(d, event);
			break;
		case "hand-back":
			onHandBack(d, event);
			break;
		case "switch":
			changeMode(d, event.mode);
			break;
		case "movement-switch":
			onMovementSwitch(d, event);
			break;
		case "review-kept":
			takeReply(d, event.decision, "review", null);
			break;
		case "turn":
			onTurn(d);
			break;
		case "compaction":
			d.s = { ...d.s, compactions: d.s.compactions + 1, turns: { ...d.s.turns, sinceReminder: 0 } };
			break;
		case "connection":
			onConnection(d, event);
			break;
		case "budget":
			d.s = { ...d.s, budget: event.state };
			break;
		case "timer":
			onTimer(d, event);
			break;
		case "mind-idle":
			onMindIdle(d, event);
			break;

		case "mind-observe":
			onMindObserve(d, event);
			break;
	}

	return { state: d.s, effects: d.effects };
}

/** Rebuilds a session from its first state and its journal. Recovery and the replay tests both use it. */
export function replay(initial: AgentSession, events: readonly SessionEvent[], config: ReduceConfig = DEFAULT_REDUCE): AgentSession {
	return events.reduce((s, e) => reduce(s, e, config).state, initial);
}

export const nextDecisionNumber = (s: AgentSession): number => s.counters.decision + 1;
