import { Result, TaggedError } from "better-result";
import type { AcceptedAction, ActionProposal, AgentSession, AppliedInput, DecisionBasis, MotorCapability, MotorIntent, ObservationMeta, Rejection, StopCondition } from "../../sandbox/src/bridge/domain.ts";
import { isReview, isWorldPath, liveActions, worldPathOf } from "../../sandbox/src/bridge/domain.ts";
import type { ActionId, DecisionId, Instant } from "../../sandbox/src/bridge/ids.ts";
import { mintId, plus } from "../../sandbox/src/bridge/ids.ts";
import { isGameScreen, type ScreenKind } from "../../sandbox/src/bridge/screen.ts";

/** How long a one-shot input may wait to be applied, from the moment it is admitted. */
const ONE_SHOT_MS = 1000;

/** A reply that is not admitted, and why. */
export class Refusal extends TaggedError("Refusal")<{ reason: Rejection; message: string }> {}

const refuse = (reason: Rejection): Result<never, Refusal> => Result.err(new Refusal({ reason, message: reason }));

const ACTING: readonly AgentSession["mode"][] = ["starting", "playing", "recovering", "disconnected"];

export const capabilityOf = (intent: MotorIntent): MotorCapability | null => {
	switch (intent.kind) {
		case "move":
		case "drive":
		case "keys":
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

/** Every move and hold stops on a new screen or on death, whatever was asked. Damage stops nothing (ADR-0022). The harness adds these. */
export const MANDATORY_STOPS: readonly StopCondition[] = [{ kind: "screen-changed" }, { kind: "death" }];

const withMandatory = (stops: readonly StopCondition[]): StopCondition[] => [...MANDATORY_STOPS, ...stops.filter((s) => !MANDATORY_STOPS.some((m) => m.kind === s.kind))];

const captureTime = (o: ObservationMeta): Instant => plus(o.receivedAt, -o.captureAgeUpperMs);

/** The inputs the bridge applied since the picture was taken, which the picture does not show. It is an order rule: how old the picture is does not matter. */
export const appliedSince = (session: AgentSession, observation: ObservationMeta): readonly AppliedInput[] => session.control.applied.filter((i) => i.at >= captureTime(observation));

/** Whether a decision may start on this picture: no input has been applied since it was taken, and none of either slot is still waiting to be applied, so no input is missing from it. */
export const pictureShowsInputs = (session: AgentSession, observation: ObservationMeta): boolean => {
	const waiting = liveActions(session.control).some((s) => s.kind === "proposed" || s.kind === "admitted");

	return !waiting && appliedSince(session, observation).length === 0;
};

const screenAllows = (intent: MotorIntent, screen: ScreenKind): boolean => {
	switch (intent.kind) {
		case "stop":
			return true;
		case "move":
		case "drive":
		case "keys":
		case "look":
		case "hold-interaction":
			return isGameScreen(screen);
		case "ui-click":
			return !isGameScreen(screen) && screen !== "death";
		case "tap":
			if (intent.key === "respawn") return screen === "death";

			if (intent.key === "close_screen") return !isGameScreen(screen) && screen !== "death" && screen !== "disconnect";

			return isGameScreen(screen);
	}
};

const movesThePlayer = (intent: MotorIntent): boolean => intent.kind === "move" || intent.kind === "drive";

const heldDuration = (intent: MotorIntent): number | null => (intent.kind === "move" || intent.kind === "hold-interaction" ? intent.duration : null);

/**
 * Whether a request's identity is still current, judged against the basis recorded when it started: an acting mode, the same safety
 * revision and fence, for instinct and movement the action mode it fits and started under (a review of movement in cruise fits cruise), and the owner and instruction it started under. How long the request took is not part of it. Returns why not, or
 * null. Every reply of every kind is judged by this and nothing else.
 */
export const staleReason = (basis: DecisionBasis, session: AgentSession): Rejection | null => {
	const { control } = session;

	if (!ACTING.includes(session.mode)) return "mode";

	if (basis.path !== "direct" && (basis.safetyRevision !== session.safetyRevision || basis.fence !== control.fence)) return "stale-basis";

	if (basis.fence !== control.fence) return "stale-fence";

	if (isWorldPath(basis.path) && (basis.actionMode !== control.actionMode || (basis.path !== worldPathOf(control.actionMode) && !isReview(basis)))) return "wrong-mode";

	if (isWorldPath(basis.path) && (control.owner !== "movement" || control.instruction === null || basis.instructionRevision !== control.instruction.revision)) return "wrong-owner";

	if (basis.path === "gui" && control.owner !== "gui") return "wrong-owner";

	if (basis.path === "direct" && control.owner === "gui") return "wrong-owner";

	return null;
};

/**
 * Decides whether a proposal may become an action in the session it comes back to. A proposal is not enough: the request's identity must
 * be current, and the inputs applied since the frame and the screen must still fit. How old the frame is does not matter, and a held
 * action runs for the duration it chose. Pure.
 */
export function admit(proposal: ActionProposal, basis: DecisionBasis, session: AgentSession, now: Instant, decision: DecisionId | null): Result<AcceptedAction, Refusal> {
	const { intent } = proposal;
	const { control } = session;
	const stale = staleReason(basis, session);

	if (stale !== null) return refuse(stale);
	const observation = session.frames.used[basis.observation];

	if (observation === undefined) return refuse("stale-frame");

	if (!screenAllows(intent, session.screen.kind)) return refuse("wrong-screen");
	const group = capabilityOf(intent);

	if (group !== null && !session.capabilities.includes(group)) return refuse("capability");

	if (isWorldPath(basis.path) && group !== null && group !== "move" && group !== "look") return refuse("capability");

	if (intent.kind === "drive" && basis.path !== "instinct") return refuse("capability");

	if (basis.path === "gui" && group !== null && group !== "ui") return refuse("capability");

	const issued = (validUntil: Instant, stops: readonly StopCondition[]): Result<AcceptedAction, Refusal> => {
		const id: ActionId = mintId<"Action">("act", session.counters.action + 1);

		return Result.ok({ id, decision, path: basis.path, fence: control.fence, basedOn: basis.observation, issuedAt: now, validUntil, proposal: { ...proposal, stopWhen: stops } });
	};

	if (intent.kind === "stop") return issued(plus(now, ONE_SHOT_MS), proposal.stopWhen);

	if (basis.path !== "direct") {
		const since = appliedSince(session, observation);
		const running = control.hold;
		// The path's own running hold is its continuing input, not input that intervened (design.md, "Admission without age rules" 3).
		const anotherMoving = running !== null && (running.kind === "admitted" || running.kind === "running") && running.action.path !== basis.path && movesThePlayer(running.action.proposal.intent);
		const continuation = intent.kind === "move" && since.every((i) => i.kind === "move" && i.direction === intent.direction);
		const recoveryTap = intent.kind === "tap" && (intent.key === "respawn" || intent.key === "close_screen");

		if (!recoveryTap && !continuation && (since.length > 0 || (anotherMoving && intent.kind !== "move"))) return refuse("intervening-input");
	}

	if (intent.kind === "drive") return control.instruction === null ? refuse("wrong-owner") : issued(control.instruction.validUntil, withMandatory(proposal.stopWhen));
	const duration = heldDuration(intent);

	return issued(plus(now, duration ?? ONE_SHOT_MS), duration === null ? proposal.stopWhen : withMandatory(proposal.stopWhen));
}
