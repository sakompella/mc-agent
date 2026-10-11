import type { ClassifierAnswer, ClassifierApi, ClassifierContext, ClassifierModel, ClassifierResult, Models } from "@earendil-works/pi-ai";
import { Result } from "better-result";
import type { DecisionFailure } from "../domain.ts";
import { text } from "../ids.ts";
import {
	type CallUsage,
	type ControlPacket,
	type ControlPolicy,
	DecisionError,
	MOVEMENT_CHOICE_CRITERIA,
	MOVEMENT_CHOICE_IDS,
	type MovementChoice,
	type PolicyResult,
	proposalOf,
	type ReadFrame,
} from "./policy.ts";

export type ClassifierPolicyOptions = {
	models: Pick<Models, "classify">;
	model: ClassifierModel<ClassifierApi>;
	readFrame: ReadFrame;
	/** A forward choice is vetoed to `stop` when the chance of a hazard ahead is above this. */
	hazardThreshold?: number;
	/** Above this chance the main model is asked instead of stopping. */
	askMainHazard?: number;
	/** The limit of one call. A call that passes it fails with `timeout`. */
	timeoutMs?: number;
	/** A check of the frame's own pixels for a hazard on the ground right ahead. It vetoes a forward choice whatever the model said. */
	groundCheck?: (frame: Uint8Array) => boolean;
	/** After this many forward choices in a row are vetoed, the controller hands back to the main model instead of standing still. */
	vetoesBeforeHandBack?: number;
};

export const DEFAULT_HAZARD_THRESHOLD = 0.3;

export const DEFAULT_ASK_MAIN_HAZARD = 0.8;

export const DEFAULT_VETOES_BEFORE_HAND_BACK = 3;

/**
 * The same two questions on every call, in every scene. The screen is not asked: the mod reports it. The hazard question asks only about
 * the next step or two: asked about anything "ahead", both backends said yes to lava far off or to the side in 49 and 54 of 59 saved
 * frames, and the veto stopped most steps of a lava run (`agent-ts/calibration/README.md`).
 */
export const MOVEMENT_QUESTIONS: ClassifierContext["questions"] = {
	action: {
		type: "choice",
		instructions: "Which one short control best follows the instruction in this picture?",
		criteria: MOVEMENT_CHOICE_CRITERIA,
	},
	hazard: {
		type: "bool",
		instructions: "Look only at the ground the next one or two steps straight ahead would land on (the bottom middle of the picture, just above the hotbar) and the block underfoot. Is there lava, water, a drop or a hostile mob there?",
		criteria: { true: "Yes, one of them is right in front, within one or two steps, or underfoot", false: "No, the ground right in front is safe. Hazards farther away or off to the side do not count" },
	},
};

/**
 * What the call may know (ADR-0001): the instruction, what is held, the last outcomes, the screen kind and, on runs that switch it on, the
 * height grid. The frame goes in `images`. Without a grid the state is exactly what it was before the grid existed.
 */
export function controlContext(packet: ControlPacket, frame: Uint8Array): ClassifierContext {
	const held = packet.input.running === null ? "nothing" : `${packet.input.running}, ${packet.input.remainingMs} ms left`;
	const state: ClassifierContext["state"] = { objective: packet.instruction, screen: packet.screen, input_held: held, last_outcomes: [...packet.outcomes] };

	if (packet.heightGrid !== null) state.height_grid = packet.heightGrid;

	return {
		state,
		images: [{ type: "image", data: Buffer.from(frame).toString("base64"), mimeType: "image/png" }],
		questions: MOVEMENT_QUESTIONS,
	};
}

const MOVES_FORWARD: readonly MovementChoice[] = ["forward-short", "forward-medium"];

const usageOf = (result: ClassifierResult): CallUsage | null =>
	result.usage === undefined ? null : { inputTokens: result.usage.input, outputTokens: result.usage.output, costUsd: result.usage.cost.total };

/** How a failed call is named in the session. The classifier contract gives only a message, so it is read for its cause. */
export function failureOf(result: ClassifierResult, signal: AbortSignal): DecisionFailure {
	const message = result.errorMessage ?? "";

	if (signal.aborted && signal.reason instanceof Error && signal.reason.name === "TimeoutError") return "timeout";

	if (result.stopReason === "aborted") return "aborted";

	if (/timed out|timeout/iu.test(message)) return "timeout";

	if (/refus|HTTP (400|401|403|422)\b/iu.test(message)) return "refused";

	if (/malformed|did not return/iu.test(message)) return "parse";

	return "transport";
}

const parseError = (message: string): Result<never, DecisionError> => Result.err(new DecisionError({ why: "parse", message }));

function choiceOf<T extends string>(answers: ClassifierResult["answers"], id: string, allowed: readonly T[]): Result<{ choice: T; probability: number | null }, DecisionError> {
	const answer: ClassifierAnswer | undefined = answers[id];

	if (answer?.type !== "choice") return parseError(`no ${id} answer`);
	const choice = allowed.find((option) => option === answer.choice);

	if (choice === undefined) return parseError(`no valid ${id} answer`);
	const probability = answer.probabilities[choice] ?? answer.confidence;

	return Result.ok({ choice, probability: Number.isFinite(probability) ? probability : null });
}

/** What can veto a forward step: the model's hazard probability above `hazard`, or the pixel check of the ground ahead. */
export type HazardRule = { hazard: number; askMain: number; groundHazard: boolean };

/** A result, and whether a hazard turned a forward choice into a stop. */
export type MappedAnswers = { result: PolicyResult; vetoed: boolean };

/** The mapping of the answers to a result. A hand-back wins over a move, and a hazard turns a forward choice into a stop. */
export function resultOf(packet: ControlPacket, result: ClassifierResult, rule: HazardRule): Result<MappedAnswers, DecisionError> {
	const usage = usageOf(result);
	const action = choiceOf(result.answers, "action", MOVEMENT_CHOICE_IDS);

	if (action.isErr()) return Result.err(action.error);
	const hazardAnswer = result.answers.hazard;

	if (hazardAnswer?.type !== "bool" || !Number.isFinite(hazardAnswer.probability)) return parseError("no valid hazard answer");
	const hazard = hazardAnswer.probability;
	const { choice, probability } = action.value;
	const handBack = (reason: "not-movement" | "unsure", why: string): Result<MappedAnswers, DecisionError> => Result.ok({ result: { kind: "hand-back", reason, why: text(why, 120), usage }, vetoed: false });

	if (choice === "not-movement") return handBack("not-movement", "the controller says this is not a movement situation");

	if (choice === "ask-main") return handBack("unsure", "the controller asks the main model");

	if (packet.screen !== "game" && choice !== "stop") return handBack("not-movement", `the ${packet.screen} screen is open`);

	if (MOVES_FORWARD.includes(choice) && (hazard > rule.hazard || rule.groundHazard)) {
		if (hazard > rule.askMain) return handBack("unsure", `a hazard right ahead is very likely (${hazard.toFixed(2)})`);
		const reason = text(rule.groundHazard ? "stop: lava on the ground ahead" : "stop: hazard ahead", 60);

		return Result.ok({ result: { kind: "act", proposal: { ...proposalOf("stop"), reason }, confidence: null, hazard, usage }, vetoed: true });
	}

	return Result.ok({ result: { kind: "act", proposal: proposalOf(choice), confidence: probability, hazard, usage }, vetoed: false });
}

/**
 * The movement controller on any pi-ai classifier backend: the Decider, the Haiku mock, or an ordinary model behind structured outputs.
 * A hazard that keeps vetoing forward steps hands back to the main model, which can pick another way, instead of standing still until
 * the no-progress timer fires.
 */
export function classifierPolicy(options: ClassifierPolicyOptions): ControlPolicy {
	const { models, model, readFrame, hazardThreshold = DEFAULT_HAZARD_THRESHOLD, askMainHazard = DEFAULT_ASK_MAIN_HAZARD, timeoutMs, groundCheck = () => false, vetoesBeforeHandBack = DEFAULT_VETOES_BEFORE_HAND_BACK } = options;
	let vetoesInARow = 0;

	return {
		async propose(packet, signal) {
			if (signal.aborted) return Result.err(new DecisionError({ why: signal.reason instanceof Error && signal.reason.name === "TimeoutError" ? "timeout" : "aborted", message: "aborted before the call" }));
			const frame = readFrame(packet.image);
			const result = await models.classify(model, controlContext(packet, frame), { signal, timeoutMs });

			if (result.stopReason !== "stop") return Result.err(new DecisionError({ why: failureOf(result, signal), message: result.errorMessage ?? `classify ended with ${result.stopReason}` }));
			const mapped = resultOf(packet, result, { hazard: hazardThreshold, askMain: askMainHazard, groundHazard: groundCheck(frame) });

			if (mapped.isErr()) return Result.err(mapped.error);
			const { vetoed, result: answer } = mapped.value;
			vetoesInARow = vetoed ? vetoesInARow + 1 : 0;

			if (vetoesInARow < vetoesBeforeHandBack) return Result.ok(answer);
			vetoesInARow = 0;

			return Result.ok({ kind: "hand-back", reason: "unsure", why: text(`a hazard right ahead stopped ${vetoesBeforeHandBack} forward steps in a row`, 120), usage: answer.usage });
		},
	};
}
