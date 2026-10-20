import type { AcceptedAction, ActionMode, ActionOutcome, MotorIntent, Rejection } from "./domain.ts";

/** What each action mode does, in the one wording the mind reads: its mode line and the descriptions of its `move` and `mode` tools. */
export const CRUISE_LAYERS = "Instinct, a fast model, follows your instruction and keeps you moving, updating the direction often. Movement looks in now and then and may switch to careful.";

export const CAREFUL_LAYERS = "Movement chooses each action toward your instruction and may switch to cruise.";

export const describeLayers = (mode: ActionMode): string => (mode === "cruise" ? CRUISE_LAYERS : CAREFUL_LAYERS);

/** The action mode as the mind is told it: harness state, not game data. */
export const describeActionMode = (mode: ActionMode): string => `Action mode: ${mode}. ${describeLayers(mode)}`;

export const describeIntent = (intent: MotorIntent): string => {
	switch (intent.kind) {
		case "move":
			return `walk ${intent.direction} for ${intent.duration} ms`;
		case "drive":
			return `keep walking ${intent.direction}${intent.jump ? " and jumping" : ""}${intent.gait === "sneak" ? ", sneaking" : ""}`;
		case "look":
			return `turn the camera ${intent.yaw} degrees`;
		case "tap":
			return `press ${intent.key}`;
		case "hold-interaction":
			return `hold ${intent.button} for ${intent.duration} ms`;
		case "ui-click":
			return "slot" in intent.at ? `click slot ${intent.at.slot}` : `click at ${Math.round(intent.at.x * 100)}%, ${Math.round(intent.at.y * 100)}% of the screen`;
		case "stop":
			return "release all keys";
	}
};

const REFUSALS: Record<Rejection, string> = {
	"stale-basis": "something unsafe or relevant changed since the picture it was based on",
	"stale-fence": "a newer stop or instruction had already ended that authority",
	"stale-frame": "the picture it was based on is no longer available",
	"intervening-input": "other input had been applied since the picture, so the geometry may have changed",
	"wrong-owner": "another part holds the input right now (the GUI controller, or the movement controller is not running)",
	"wrong-screen": "that input makes no sense on the screen that is open",
	capability: "the bridge does not offer that kind of input",
	expired: "its time had already run out",
	mode: "the agent is paused, stopped or not in a state to act",
	"wrong-mode": "the part that chose it does not act in the current action mode",
	unsupported: "the bridge refused it",
	"never-applied": "the bridge never received it",
	"clock-uncertain": "the clocks of the program and the game disagree too much to give a safe deadline",
};

export const describeRefusal = (reason: Rejection): string => REFUSALS[reason];

/** What an action came to, in words the agent can use. "Expired" says only that the authority ended, never that something was reached. */
export function describeOutcome(action: AcceptedAction, outcome: ActionOutcome): string {
	const what = describeIntent(action.proposal.intent);

	switch (outcome.kind) {
		case "expired":
			return `${what}: applied by the bridge and ran for its whole time. This does not say you arrived or that anything happened.`;
		case "condition-met":
			return `${what}: stopped early because ${outcome.condition.kind === "death" ? "you died" : outcome.condition.kind === "screen-changed" ? "the screen changed" : outcome.condition.kind}. ${outcome.seen}`;
		case "cancelled":
			return `${what}: cancelled (${outcome.reason}).`;
		case "superseded":
			return `${what}: replaced by a newer action.`;
		case "rejected":
			return `${what}: not applied, because ${REFUSALS[outcome.reason]}.`;
		case "application-unknown":
			return `${what}: UNKNOWN whether the bridge applied it. Look at the picture before repeating it.`;
	}
}
