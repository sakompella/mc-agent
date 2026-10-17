import { type Result, TaggedError } from "better-result";
import { type ActionProposal, type DecisionFailure, degrees, type Direction, type ImageRef, type MotorIntent } from "../domain.ts";
import type { BoundedText, ObservationId } from "../ids.ts";
import { text } from "../ids.ts";

/** Reads the bytes of a frame the hub kept. The packets carry only the content id. */
export type ReadFrame = (image: ImageRef) => Uint8Array;

/** What a call cost, as the service reported it. `inputTokens` is everything the model read, cached or not. */
export type CallUsage = { inputTokens: number; outputTokens: number; costUsd: number | null };

/** A model call that failed. `why` is what the session records. `usage` is what the service billed for it, when it said. */
export class DecisionError extends TaggedError("DecisionError")<{ why: DecisionFailure; message: string; usage?: CallUsage }> {}

/** What the movement controller sees: one frame, the instruction, what is held, the last two outcomes, the screen and, when on, the height grid, crosshair target and entities in view as text. No archive. */
export type ControlPacket = {
	image: ImageRef;
	ageMs: number;
	instruction: string;
	input: { running: string | null; remainingMs: number | null };
	outcomes: readonly string[];
	/** The screen kind the mod reports, so the controller can tell when it is not the game world. */
	screen: string;
	/** Health as the HUD showed it before and after a drop since the last request, or null. Sent once. */
	damage: { from: number; to: number } | null;
	/** What the mind did directly since the last request, each with its outcome, sent once. Careful movement's request shows it; instinct's does not. */
	mindActions: readonly string[];
	/** The frame's height grid as text, on runs that switch it on; null otherwise or when the mod had none. */
	heightGrid: string | null;
	/** The frame's crosshair target as text, on runs that switch it on; null otherwise or when the mod had none. */
	crosshair: string | null;
	/** The frame's entities in view as text, on runs that switch it on; null otherwise or when the mod had none. */
	entities: string | null;
};

export type PolicyResult =
	| {
			kind: "act";
			proposal: ActionProposal;
			/** Probability the chosen action was given, when the model reports one (vote share, or the service's own). */
			confidence: number | null;
			usage: CallUsage | null;
	  }
	| { kind: "hand-back"; reason: "not-movement" | "unsure"; why: BoundedText; usage: CallUsage | null };

/**
 * The movement controller. It picks one bounded movement from a frame and a short instruction. Every backend answers the same fixed
 * questions, so a scene never changes the question set. Its choices include `not-movement`, which hands the screen to the GUI controller.
 */
export interface ControlPolicy {
	propose(packet: ControlPacket, signal: AbortSignal): Promise<Result<PolicyResult, DecisionError>>;
}

/** What the GUI controller sees: the current frame, the screen as text, the instruction from the main model and its own last actions. */
export type GuiPacket = {
	observation: ObservationId;
	image: ImageRef;
	ageMs: number;
	screenText: string;
	instruction: string | null;
	recent: readonly string[];
};

export type GuiAnswer =
	| { kind: "act"; proposal: ActionProposal; usage: CallUsage | null }
	/** The GUI controller is finished, or stuck. `outcome` is rich text for the main conversation. */
	| { kind: "done"; ok: boolean; outcome: BoundedText; usage: CallUsage | null };

/** The GUI controller. It works menus from the frame with bounded clicks and keys. Screen-state text is a hint, not an API. */
export interface GuiPolicy {
	propose(packet: GuiPacket, signal: AbortSignal): Promise<Result<GuiAnswer, DecisionError>>;
}

/** The movement controller's answer space. Each choice is one bounded input, or a hand-back. */
export const MOVEMENT_CHOICES = {
	"forward-short": { kind: "move", direction: "forward", gait: "walk", jump: false, duration: 250 },
	"forward-medium": { kind: "move", direction: "forward", gait: "walk", jump: false, duration: 500 },
	"back-short": { kind: "move", direction: "back", gait: "walk", jump: false, duration: 250 },
	"strafe-left-short": { kind: "move", direction: "left", gait: "walk", jump: false, duration: 250 },
	"strafe-right-short": { kind: "move", direction: "right", gait: "walk", jump: false, duration: 250 },
	"look-left-small": { kind: "look", yaw: degrees(-15), pitch: degrees(0), overMs: 0 },
	"look-right-small": { kind: "look", yaw: degrees(15), pitch: degrees(0), overMs: 0 },
	stop: { kind: "stop" },
} as const satisfies Record<string, MotorIntent>;

export type MovementChoice = keyof typeof MOVEMENT_CHOICES | "not-movement" | "ask-main";

// SAFETY: Object.keys of a const object lists exactly its keys.
export const MOVEMENT_CHOICE_IDS = [...(Object.keys(MOVEMENT_CHOICES) as (keyof typeof MOVEMENT_CHOICES)[]), "not-movement", "ask-main"] as const satisfies readonly MovementChoice[];

/** What each choice means, in the words every backend is asked with. Fixed across scenes. */
export const MOVEMENT_CHOICE_CRITERIA: Record<MovementChoice, string> = {
	"forward-short": "Walk straight ahead for a short step",
	"forward-medium": "Walk straight ahead for a longer step; the way is clearly open",
	"back-short": "Step back away from what is ahead",
	"strafe-left-short": "Sidestep left without turning the camera",
	"strafe-right-short": "Sidestep right without turning the camera",
	"look-left-small": "Turn the camera a little to the left",
	"look-right-small": "Turn the camera a little to the right",
	stop: "Stay in place",
	"not-movement": "This is not a movement situation: a menu, an item or a block needs handling, not walking",
	"ask-main": "The picture is unclear, or the instruction no longer fits it, for example the thing it names is not in the picture any more. Ask the main model",
};

export type ChoiceIntents = Readonly<Record<keyof typeof MOVEMENT_CHOICES, MotorIntent>>;

const drive = (direction: Direction): MotorIntent => ({ kind: "drive", direction, gait: "walk", jump: false });

/**
 * The same choices as instinct reads them in cruise: a step becomes a drive in its direction that holds until the next answer, a look is a
 * pulse beside the drive, and stop lets go. The questions and their wording are the movement controller's, unchanged.
 */
export const DRIVE_CHOICES: ChoiceIntents = {
	"forward-short": drive("forward"),
	"forward-medium": drive("forward"),
	"back-short": drive("back"),
	"strafe-left-short": drive("left"),
	"strafe-right-short": drive("right"),
	"look-left-small": MOVEMENT_CHOICES["look-left-small"],
	"look-right-small": MOVEMENT_CHOICES["look-right-small"],
	stop: MOVEMENT_CHOICES.stop,
};

/** A choice turned into a proposal. The reason is the choice itself. */
export const proposalOf = (choice: keyof typeof MOVEMENT_CHOICES, choices: ChoiceIntents = MOVEMENT_CHOICES): ActionProposal => ({ intent: choices[choice], stopWhen: [], reason: text(choice, 60) });
