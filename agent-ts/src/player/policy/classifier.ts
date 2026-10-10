import type { ClassifierAnswer, ClassifierApi, ClassifierContext, ClassifierModel, ClassifierResult, Models } from "@earendil-works/pi-ai";
import type { DecisionFailure } from "../domain.ts";
import { text } from "../ids.ts";
import type { ControlPacket } from "../packet.ts";
import {
	type CallUsage,
	type ControlPolicy,
	DecisionError,
	FAST_CHOICE_CRITERIA,
	FAST_CHOICE_IDS,
	FAST_SCREENS,
	type FastChoice,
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
	/** Above this chance the driver is asked instead of stopping. */
	askDriverHazard?: number;
	/** The limit of one call. A call that passes it fails with `timeout`. */
	timeoutMs?: number;
};

export const DEFAULT_HAZARD_THRESHOLD = 0.3;
export const DEFAULT_ASK_DRIVER_HAZARD = 0.8;

const SCREEN_CRITERIA: Record<(typeof FAST_SCREENS)[number], string> = {
	play: "The normal first-person view of the world",
	menu: "A menu or the inventory is open",
	death: "The death screen",
	disconnect: "A disconnected or connection-lost screen",
	unknown: "The picture does not show which screen it is",
};

/** The same three questions on every call, in every scene. */
export const FAST_QUESTIONS: ClassifierContext["questions"] = {
	action: {
		type: "choice",
		instructions: "Which one short control best serves the objective in this picture?",
		criteria: FAST_CHOICE_CRITERIA,
	},
	hazard: {
		type: "bool",
		instructions: "Is there lava, water, a drop or a hostile mob ahead of the player or underfoot?",
		criteria: { true: "Yes, at least one of them is ahead or underfoot", false: "No, the way ahead and the ground look safe" },
	},
	screen: {
		type: "choice",
		instructions: "Which screen is shown?",
		criteria: SCREEN_CRITERIA,
	},
};

/** What the call may know (ADR-0001): the intent, what is held, and the last outcomes. The frame goes in `images`. */
export function controlContext(packet: ControlPacket, frame: Uint8Array): ClassifierContext {
	const held = packet.input.running === null ? "nothing" : `${packet.input.running}, ${packet.input.remainingMs} ms left`;
	return {
		state: { objective: packet.intent.instruction, input_held: held, last_outcomes: [...packet.outcomes] },
		images: [{ type: "image", data: Buffer.from(frame).toString("base64"), mimeType: "image/png" }],
		questions: FAST_QUESTIONS,
	};
}

const MOVES_FORWARD: readonly FastChoice[] = ["forward-short", "forward-medium"];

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

function choiceOf<T extends string>(answers: ClassifierResult["answers"], id: string, allowed: readonly T[]): { choice: T; probability: number | null } {
	const answer: ClassifierAnswer | undefined = answers[id];
	if (answer?.type !== "choice" || !(allowed as readonly string[]).includes(answer.choice)) throw new DecisionError("parse", `no valid ${id} answer`);
	const probability = answer.probabilities[answer.choice] ?? answer.confidence;
	return { choice: answer.choice as T, probability: Number.isFinite(probability) ? probability : null };
}

/** The mapping of the three answers to a result. Ask-driver wins over a move, a screen mismatch over a hazard, and a hazard turns a forward choice into a stop. */
export function resultOf(packet: ControlPacket, result: ClassifierResult, thresholds: { hazard: number; askDriver: number }): PolicyResult {
	const usage = usageOf(result);
	const action = choiceOf(result.answers, "action", FAST_CHOICE_IDS);
	const screen = choiceOf(result.answers, "screen", FAST_SCREENS);
	const hazardAnswer = result.answers.hazard;
	if (hazardAnswer?.type !== "bool" || !Number.isFinite(hazardAnswer.probability)) throw new DecisionError("parse", "no valid hazard answer");
	const hazard = hazardAnswer.probability;
	const ask = (why: string): PolicyResult => ({ kind: "ask-driver", why: text(why, 120), usage });

	if (action.choice === "ask-driver") return ask("the controller asks for the driver");
	if (screen.choice !== packet.observation.screen) return ask(`the picture shows the ${screen.choice} screen, not ${packet.observation.screen}`);
	if (action.choice !== "stop" && screen.choice !== "play") return ask(`the ${screen.choice} screen is open`);
	if (MOVES_FORWARD.includes(action.choice) && hazard > thresholds.hazard) {
		if (hazard > thresholds.askDriver) return ask(`a hazard ahead is very likely (${hazard.toFixed(2)})`);
		return { kind: "act", proposal: { ...proposalOf("stop"), reason: text("stop: hazard ahead", 60) }, confidence: null, hazard, usage };
	}
	return { kind: "act", proposal: proposalOf(action.choice), confidence: action.probability, hazard, usage };
}

export function classifierPolicy({ models, model, readFrame, hazardThreshold = DEFAULT_HAZARD_THRESHOLD, askDriverHazard = DEFAULT_ASK_DRIVER_HAZARD, timeoutMs }: ClassifierPolicyOptions): ControlPolicy {
	return {
		async propose({ packet, signal }) {
			if (signal.aborted) throw new DecisionError(signal.reason instanceof Error && signal.reason.name === "TimeoutError" ? "timeout" : "aborted", "aborted before the call");
			const result = await models.classify(model, controlContext(packet, readFrame(packet.observation.image)), { signal, timeoutMs });
			if (result.stopReason !== "stop") throw new DecisionError(failureOf(result, signal), result.errorMessage ?? `classify ended with ${result.stopReason}`);
			return resultOf(packet, result, { hazard: hazardThreshold, askDriver: askDriverHazard });
		},
	};
}
