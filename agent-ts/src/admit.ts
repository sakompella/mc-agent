import { Result, TaggedError } from "better-result";
import type { AcceptedAction, ActionProposal, AgentSession, DecisionBasis, MotorCapability, MotorIntent, ObservationMeta, Rejection, StopCondition } from "./domain.ts";
import type { ActionId, DecisionId, Instant } from "./ids.ts";
import { elapsed, instant, mintId, plus } from "./ids.ts";
import { isGameScreen, type ScreenKind } from "./screen.ts";

/** The age and deadline limits. Proposed values from the design; the experiments tune them. */
export type AdmissionLimits = {
	/** Oldest frame a movement controller reply may act on. */
	movementSourceAgeMs: number;
	/** A movement action's hard end, from the capture of its frame. */
	movementDeadlineMs: number;
	/** Oldest frame a GUI controller reply may act on. */
	guiSourceAgeMs: number;
	/** How long a one-shot input may wait to be applied. */
	oneShotMs: number;
};

export const DEFAULT_LIMITS: AdmissionLimits = { movementSourceAgeMs: 1000, movementDeadlineMs: 1250, guiSourceAgeMs: 4000, oneShotMs: 1000 };

/** A reply that is not admitted, and why. */
export class Refusal extends TaggedError("Refusal")<{ reason: Rejection; message: string }> {}

const refuse = (reason: Rejection): Result<never, Refusal> => Result.err(new Refusal({ reason, message: reason }));

const ACTING: readonly AgentSession["mode"][] = ["starting", "playing", "recovering", "disconnected"];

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

/** Every move and hold stops on a new screen or on death, whatever was asked. Damage stops nothing (ADR-0022). The harness adds these. */
export const MANDATORY_STOPS: readonly StopCondition[] = [{ kind: "screen-changed" }, { kind: "death" }];

const withMandatory = (stops: readonly StopCondition[]): StopCondition[] => [...MANDATORY_STOPS, ...stops.filter((s) => !MANDATORY_STOPS.some((m) => m.kind === s.kind))];

const captureTime = (o: ObservationMeta): Instant => plus(o.receivedAt, -o.captureAgeUpperMs);

export const sourceAge = (o: ObservationMeta, now: Instant): number => elapsed(o.receivedAt, now) + o.captureAgeUpperMs;

const screenAllows = (intent: MotorIntent, screen: ScreenKind): boolean => {
	switch (intent.kind) {
		case "stop":
			return true;
		case "move":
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

const heldDuration = (intent: MotorIntent): number | null => (intent.kind === "move" || intent.kind === "hold-interaction" ? intent.duration : null);

/**
 * Decides whether a proposal may become an action in the session it comes back to. A proposal is not enough: the safety revision, the
 * fence, who owns the input, the frame's age, the inputs applied since the frame and the screen must all still fit. Pure.
 */
export function admit(proposal: ActionProposal, basis: DecisionBasis, session: AgentSession, now: Instant, decision: DecisionId | null, limits: AdmissionLimits = DEFAULT_LIMITS): Result<AcceptedAction, Refusal> {
	const { intent } = proposal;
	const { control } = session;

	if (!ACTING.includes(session.mode)) return refuse("mode");

	if (basis.path !== "direct" && (basis.safetyRevision !== session.safetyRevision || basis.fence !== control.fence)) return refuse("stale-basis");

	if (basis.fence !== control.fence) return refuse("stale-fence");

	if (basis.path === "movement" && (control.owner !== "movement" || control.instruction === null || basis.instructionRevision !== control.instruction.revision)) return refuse("wrong-owner");

	if (basis.path === "gui" && control.owner !== "gui") return refuse("wrong-owner");

	if (basis.path === "direct" && control.owner === "gui") return refuse("wrong-owner");
	const observation = session.frames.used[basis.observation];

	if (observation === undefined) return refuse("stale-frame");

	if (!screenAllows(intent, session.screen.kind)) return refuse("wrong-screen");
	const group = capabilityOf(intent);

	if (group !== null && !session.capabilities.includes(group)) return refuse("capability");

	if (basis.path === "movement" && group !== null && group !== "move" && group !== "look") return refuse("capability");

	if (basis.path === "gui" && group !== null && group !== "ui") return refuse("capability");

	const issued = (validUntil: Instant, stops: readonly StopCondition[]): Result<AcceptedAction, Refusal> => {
		const id: ActionId = mintId<"Action">("act", session.counters.action + 1);

		return Result.ok({ id, decision, path: basis.path, fence: control.fence, basedOn: basis.observation, issuedAt: now, validUntil, proposal: { ...proposal, stopWhen: stops } });
	};

	if (intent.kind === "stop") return issued(plus(now, limits.oneShotMs), proposal.stopWhen);

	const ageLimit = basis.path === "movement" ? limits.movementSourceAgeMs : limits.guiSourceAgeMs;

	if (sourceAge(observation, now) > ageLimit) return refuse("stale-frame");

	if (basis.path !== "direct") {
		const since = control.applied.filter((i) => i.at >= captureTime(observation));
		const running = control.action;
		const moving = running !== null && (running.kind === "admitted" || running.kind === "running") && running.action.proposal.intent.kind === "move";
		const continuation = intent.kind === "move" && since.every((i) => i.kind === "move" && i.direction === intent.direction);
		const recoveryTap = intent.kind === "tap" && (intent.key === "respawn" || intent.key === "close_screen");

		if (!recoveryTap && !continuation && (since.length > 0 || (moving && intent.kind !== "move"))) return refuse("intervening-input");
	}

	const duration = heldDuration(intent);
	let validUntil: Instant;

	if (duration === null) validUntil = plus(now, limits.oneShotMs);
	else if (basis.path === "movement") validUntil = instant(Math.min(plus(now, duration), plus(captureTime(observation), limits.movementDeadlineMs)));
	else validUntil = plus(now, duration);

	if (validUntil <= now) return refuse("expired");

	return issued(validUntil, duration === null ? proposal.stopWhen : withMandatory(proposal.stopWhen));
}
