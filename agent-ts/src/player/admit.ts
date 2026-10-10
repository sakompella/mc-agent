import type { AcceptedAction, ActionProposal, DecisionBasis, DecisionReply, MotorCapability, MotorIntent, ObservationMeta, PlayerSession, Rejection, StopCondition } from "./domain.ts";
import type { ActionId, DecisionId, Instant } from "./ids.ts";
import { elapsed, mintId, plus } from "./ids.ts";

/** The age and deadline limits. Proposed values from the design (section 4); the experiments tune them. */
export type AdmissionLimits = {
	/** Oldest frame a direct Sonnet reply may act on. */
	driverSourceAgeMs: number;
	/** Oldest frame a fast controller reply may act on. */
	fastSourceAgeMs: number;
	/** A fast action's hard end, from the capture of its frame. */
	fastDeadlineMs: number;
	/** How long a one-shot input may wait to be applied. */
	oneShotMs: number;
};
export const DEFAULT_LIMITS: AdmissionLimits = { driverSourceAgeMs: 4000, fastSourceAgeMs: 1000, fastDeadlineMs: 1250, oneShotMs: 1000 };

export type AdmissionState = { session: PlayerSession; now: Instant; decision: DecisionId; limits: AdmissionLimits };
export type Admission = { kind: "admitted"; action: AcceptedAction | null } | { kind: "rejected"; reason: Rejection };

const rejected = (reason: Rejection): Admission => ({ kind: "rejected", reason });
const admitted = (action: AcceptedAction | null = null): Admission => ({ kind: "admitted", action });

const ACTING_MODES: readonly PlayerSession["mode"][] = ["starting", "playing", "recovering"];

export const capabilityOf = (intent: MotorIntent): MotorCapability | null => {
	switch (intent.kind) {
		case "move":
			return "move";
		case "look":
			return "look";
		case "hold-interaction":
			return "interact";
		case "tap":
		case "ui-click":
			return "ui";
		case "stop":
			return null;
	}
};

/** Every move and hold stops on a new screen or a HUD alert, whatever the model asked for. The harness adds these. */
export const MANDATORY_STOPS: readonly StopCondition[] = [{ kind: "screen-changed" }, { kind: "hud-alert" }];

const withMandatory = (stops: readonly StopCondition[]): StopCondition[] => [...MANDATORY_STOPS, ...stops.filter((s) => !MANDATORY_STOPS.some((m) => m.kind === s.kind))];

const captureTime = (o: ObservationMeta): Instant => plus(o.receivedAt, -o.captureAgeUpperMs);
const sourceAge = (o: ObservationMeta, now: Instant): number => elapsed(o.receivedAt, now) + o.captureAgeUpperMs;

const screenAllows = (intent: MotorIntent, screen: PlayerSession["screen"]): boolean => {
	switch (intent.kind) {
		case "stop":
			return true;
		case "move":
		case "look":
		case "hold-interaction":
			return screen === "play";
		case "ui-click":
			return screen === "menu";
		case "tap":
			if (intent.key === "respawn") return screen === "death";
			if (intent.key === "close_screen") return screen === "menu";
			return screen === "play";
	}
};

const heldDuration = (intent: MotorIntent): number | null => (intent.kind === "move" || intent.kind === "hold-interaction" ? intent.duration : null);

/** The action an `act` reply asks for, if the state it comes back to still allows it. */
function admitAction(proposal: ActionProposal, basis: DecisionBasis, { session, now, decision, limits }: AdmissionState): Admission {
	const { intent } = proposal;
	const activity = session.current === null ? undefined : session.activities[session.current];
	if (activity === undefined || activity.state.kind !== "active") return rejected("no-activity");
	const goalId = activity.goals.at(-1);
	const goal = goalId === undefined ? undefined : session.goals[goalId];
	if (goalId === undefined || goal === undefined || goal.state.kind !== "active") return rejected("no-goal");
	if (basis.fence !== session.control.fence) return rejected("stale-fence");
	const observation = session.frames.used[basis.observation];
	if (observation === undefined) return rejected("stale-frame");
	if (!screenAllows(intent, session.screen)) return rejected("wrong-screen");
	const group = capabilityOf(intent);
	if (group !== null && !session.capabilities.includes(group)) return rejected("capability");
	if (basis.path === "fast") {
		const standing = session.control.intent;
		if (standing === null || standing.activity !== activity.id) return rejected("stale-basis");
		if (group !== null && !standing.allowed.includes(group)) return rejected("capability");
	}

	const issued = (validUntil: Instant, stops: readonly StopCondition[]): Admission => {
		const id: ActionId = mintId<"Action">("act", session.counters.action + 1);
		return admitted({ id, decision, goal: goalId, path: basis.path, fence: session.control.fence, basedOn: basis.observation, issuedAt: now, validUntil, proposal: { ...proposal, stopWhen: stops } });
	};
	if (intent.kind === "stop") return issued(plus(now, limits.oneShotMs), proposal.stopWhen);

	const ageLimit = basis.path === "fast" ? limits.fastSourceAgeMs : limits.driverSourceAgeMs;
	if (sourceAge(observation, now) > ageLimit) return rejected("stale-frame");

	const since = session.control.applied.filter((i) => i.at >= captureTime(observation));
	const running = session.control.action;
	const moving = running !== null && (running.kind === "admitted" || running.kind === "running") && running.action.proposal.intent.kind === "move";
	const continuation = intent.kind === "move" && since.every((i) => i.kind === "move" && i.direction === intent.direction);
	const recoveryTap = intent.kind === "tap" && (intent.key === "respawn" || intent.key === "close_screen");
	if (!recoveryTap && !continuation && (since.length > 0 || (moving && intent.kind !== "move"))) return rejected("intervening-input");

	const duration = heldDuration(intent);
	const limit = captureTime(observation);
	const validUntil = duration === null ? plus(now, limits.oneShotMs) : basis.path === "fast" ? (Math.min(plus(now, duration), plus(limit, limits.fastDeadlineMs)) as Instant) : plus(now, duration);
	if (validUntil <= now) return rejected("expired");
	return issued(validUntil, duration === null ? proposal.stopWhen : withMandatory(proposal.stopWhen));
}

/**
 * Decides whether a parsed reply may change the session it returns to. A good parse is not enough: the revisions, the fence, the
 * frame's age, the inputs applied since the frame and the screen must all still fit. It is a pure function of its arguments.
 */
export function admit(reply: DecisionReply, basis: DecisionBasis, state: AdmissionState): Admission {
	const { session } = state;
	const known = (id: string | null, set: readonly { id: string }[]) => id === null || set.some((x) => x.id === id);
	switch (reply.kind) {
		case "act":
			if (!ACTING_MODES.includes(session.mode)) return rejected("mode");
			if (basis.safetyRevision !== session.safetyRevision || basis.activityRevision !== session.activityRevision) return rejected("stale-basis");
			return admitAction(reply.action, basis, state);
		case "intend": {
			if (!ACTING_MODES.includes(session.mode)) return rejected("mode");
			if (basis.safetyRevision !== session.safetyRevision || basis.activityRevision !== session.activityRevision) return rejected("stale-basis");
			const current = session.current === null ? undefined : session.activities[session.current];
			if (current !== undefined && reply.activity.interrupt === null) return rejected("busy-activity");
			const { origin } = reply.activity;
			if (origin.kind === "request" && !session.inbox.some((m) => m.id === origin.message)) return rejected("unknown-id");
			if (reply.intent !== null && reply.intent.allowed.some((c) => !session.capabilities.includes(c))) return rejected("capability");
			return admitted();
		}
		case "activity-update": {
			if (!ACTING_MODES.includes(session.mode)) return rejected("mode");
			if (basis.activityRevision !== session.activityRevision) return rejected("stale-basis");
			const activity = session.activities[reply.activity];
			if (activity === undefined) return rejected("unknown-id");
			const { change } = reply;
			const state_ = activity.state.kind;
			switch (change.kind) {
				case "progress":
					return state_ === "active" || state_ === "candidate-complete" ? admitted() : rejected("no-activity");
				case "revise":
				case "candidate-complete":
					return session.current === activity.id && state_ === "active" ? admitted() : rejected("no-activity");
				case "suspend":
					return session.current === activity.id && (state_ === "active" || state_ === "candidate-complete") ? admitted() : rejected("no-activity");
				case "resume":
					return state_ === "suspended" ? (session.current === null ? admitted() : rejected("busy-activity")) : rejected("no-activity");
				case "abandon":
					return state_ === "active" || state_ === "candidate-complete" || state_ === "suspended" ? admitted() : rejected("no-activity");
				case "complete": {
					if (activity.state.kind !== "candidate-complete") return rejected("no-candidate");
					const candidate = session.frames.used[activity.state.observation];
					const fresh = reply.evidence.some((e) => {
						if (e.kind !== "pixels") return false;
						const seen = session.frames.used[e.observation];
						return candidate !== undefined && seen !== undefined && seen.receivedAt > candidate.receivedAt;
					});
					return fresh ? admitted() : rejected("no-fresh-evidence");
				}
			}
			return rejected("unsupported");
		}
		case "say":
			if (!known(reply.replyTo, session.inbox)) return rejected("unknown-id");
			if (reply.discharge.some((id) => !session.commitments.some((c) => c.id === id))) return rejected("unknown-id");
			return admitted();
		case "wait":
			if (!ACTING_MODES.includes(session.mode)) return rejected("mode");
			return basis.activityRevision === session.activityRevision ? admitted() : rejected("stale-basis");
		case "recall":
		case "reflect":
		case "consult":
			return admitted();
	}
}
