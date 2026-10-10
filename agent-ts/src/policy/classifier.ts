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
};

export const DEFAULT_HAZARD_THRESHOLD = 0.3;

export const DEFAULT_ASK_MAIN_HAZARD = 0.8;

/** The same two questions on every call, in every scene. The screen is not asked: the mod reports it. */
export const MOVEMENT_QUESTIONS: ClassifierContext["questions"] = {
	action: {
		type: "choice",
		instructions: "Which one short control best follows the instruction in this picture?",
		criteria: MOVEMENT_CHOICE_CRITERIA,
	},
	hazard: {
		type: "bool",
		instructions: "Is there lava, water, a drop or a hostile mob ahead of the character or underfoot?",
		criteria: { true: "Yes, at least one of them is ahead or underfoot", false: "No, the way ahead and the ground look safe" },
	},
};

/** What the call may know (ADR-0001): the instruction, what is held, the last outcomes and the screen kind. The frame goes in `images`. */
export function controlContext(packet: ControlPacket, frame: Uint8Array): ClassifierContext {
	const held = packet.input.running === null ? "nothing" : `${packet.input.running}, ${packet.input.remainingMs} ms left`;

	return {
		state: { objective: packet.instruction, screen: packet.screen, input_held: held, last_outcomes: [...packet.outcomes] },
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

/** The mapping of the answers to a result. A hand-back wins over a move, and a hazard turns a forward choice into a stop. */
export function resultOf(packet: ControlPacket, result: ClassifierResult, thresholds: { hazard: number; askMain: number }): Result<PolicyResult, DecisionError> {
	const usage = usageOf(result);
	const action = choiceOf(result.answers, "action", MOVEMENT_CHOICE_IDS);

	if (action.isErr()) return Result.err(action.error);
	const hazardAnswer = result.answers.hazard;

	if (hazardAnswer?.type !== "bool" || !Number.isFinite(hazardAnswer.probability)) return parseError("no valid hazard answer");
	const hazard = hazardAnswer.probability;
	const { choice, probability } = action.value;
	const handBack = (reason: "not-movement" | "unsure", why: string): Result<PolicyResult, DecisionError> => Result.ok({ kind: "hand-back", reason, why: text(why, 120), usage });

	if (choice === "not-movement") return handBack("not-movement", "the controller says this is not a movement situation");

	if (choice === "ask-main") return handBack("unsure", "the controller asks the main model");

	if (packet.screen !== "game" && choice !== "stop") return handBack("not-movement", `the ${packet.screen} screen is open`);

	if (MOVES_FORWARD.includes(choice) && hazard > thresholds.hazard) {
		if (hazard > thresholds.askMain) return handBack("unsure", `a hazard ahead is very likely (${hazard.toFixed(2)})`);

		return Result.ok({ kind: "act", proposal: { ...proposalOf("stop"), reason: text("stop: hazard ahead", 60) }, confidence: null, hazard, usage });
	}

	return Result.ok({ kind: "act", proposal: proposalOf(choice), confidence: probability, hazard, usage });
}

/** The movement controller on any pi-ai classifier backend: the Decider, the Haiku mock, or an ordinary model behind structured outputs. */
export function classifierPolicy(options: ClassifierPolicyOptions): ControlPolicy {
	const { models, model, readFrame, hazardThreshold = DEFAULT_HAZARD_THRESHOLD, askMainHazard = DEFAULT_ASK_MAIN_HAZARD, timeoutMs } = options;

	return {
		async propose(packet, signal) {
			if (signal.aborted) return Result.err(new DecisionError({ why: signal.reason instanceof Error && signal.reason.name === "TimeoutError" ? "timeout" : "aborted", message: "aborted before the call" }));
			const frame = readFrame(packet.image);
			const result = await models.classify(model, controlContext(packet, frame), { signal, timeoutMs });

			if (result.stopReason !== "stop") return Result.err(new DecisionError({ why: failureOf(result, signal), message: result.errorMessage ?? `classify ended with ${result.stopReason}` }));

			return resultOf(packet, result, { hazard: hazardThreshold, askMain: askMainHazard });
		},
	};
}
