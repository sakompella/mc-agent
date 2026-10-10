import type { ActionProposal, DecisionFailure, DecisionReply, ImageRef, MotorIntent } from "../domain.ts";
import type { BoundedText } from "../ids.ts";
import { text } from "../ids.ts";
import type { ControlPacket, DriverPacket } from "../packet.ts";

/** Reads the bytes of a frame the hub kept. The packet carries only the content id. */
export type ReadFrame = (image: ImageRef) => Uint8Array;

/** What a call cost, as the service reported it. */
export type CallUsage = { inputTokens: number; outputTokens: number; costUsd: number | null };

/** A model call that failed. `why` is what the session records. */
export class DecisionError extends Error {
	override readonly name = "DecisionError";
	constructor(
		readonly why: DecisionFailure,
		message: string,
	) {
		super(message);
	}
}

export type PolicyResult =
	| {
			kind: "act";
			proposal: ActionProposal;
			/** Probability the chosen action was given, when the model reports one (vote share, or the service's own). */
			confidence: number | null;
			/** Probability that something ahead is a hazard, when asked. A forward action is vetoed when it is high. */
			hazard: number | null;
			usage: CallUsage | null;
	  }
	| { kind: "ask-driver"; why: BoundedText; usage: CallUsage | null };

/**
 * The fast visual controller. It sees one frame, a short intent and the last two outcomes, and picks one bounded action.
 * Every implementation answers the same fixed questions, so a scene never changes the question set.
 */
export interface ControlPolicy {
	propose(args: { packet: ControlPacket; signal: AbortSignal }): Promise<PolicyResult>;
}

/** The Sonnet driver. It returns a parsed reply, or throws a DecisionError. */
export interface Driver {
	decide(args: { packet: DriverPacket; signal: AbortSignal }): Promise<DecisionReply>;
}

/** The fast controller's answer space. Each choice is one bounded input, or a request for the driver. */
export const FAST_CHOICES = {
	"forward-short": { kind: "move", direction: "forward", gait: "walk", jump: false, duration: 250 },
	"forward-medium": { kind: "move", direction: "forward", gait: "walk", jump: false, duration: 500 },
	"back-short": { kind: "move", direction: "back", gait: "walk", jump: false, duration: 250 },
	"strafe-left-short": { kind: "move", direction: "left", gait: "walk", jump: false, duration: 250 },
	"strafe-right-short": { kind: "move", direction: "right", gait: "walk", jump: false, duration: 250 },
	"look-left-small": { kind: "look", yaw: -15 as never, pitch: 0 as never, overMs: 0 },
	"look-right-small": { kind: "look", yaw: 15 as never, pitch: 0 as never, overMs: 0 },
	stop: { kind: "stop" },
} as const satisfies Record<string, MotorIntent>;
export type FastChoice = keyof typeof FAST_CHOICES | "ask-driver";
export const FAST_CHOICE_IDS = [...(Object.keys(FAST_CHOICES) as (keyof typeof FAST_CHOICES)[]), "ask-driver"] as const satisfies readonly FastChoice[];

/** What each choice means, in the words every controller is asked with. Fixed across scenes. */
export const FAST_CHOICE_CRITERIA: Record<FastChoice, string> = {
	"forward-short": "Walk straight ahead for a short step",
	"forward-medium": "Walk straight ahead for a longer step; the way is clearly open",
	"back-short": "Step back away from what is ahead",
	"strafe-left-short": "Sidestep left without turning the camera",
	"strafe-right-short": "Sidestep right without turning the camera",
	"look-left-small": "Turn the camera a little to the left",
	"look-right-small": "Turn the camera a little to the right",
	stop: "Stay in place",
	"ask-driver": "The picture is unclear, or the intent no longer fits it. Ask the planner",
};

/** The fixed side questions, asked with every call. */
export const FAST_SCREENS = ["play", "menu", "death", "disconnect", "unknown"] as const;

/** A choice turned into a proposal. The reason is the choice itself. */
export const proposalOf = (choice: keyof typeof FAST_CHOICES): ActionProposal => ({ intent: FAST_CHOICES[choice], stopWhen: [], reason: text(choice, 60) });
