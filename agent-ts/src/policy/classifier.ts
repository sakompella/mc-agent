import type { ClassifierAnswer, ClassifierApi, ClassifierChoiceAnswer, ClassifierContext, ClassifierModel, ClassifierResult, Models } from "@earendil-works/pi-ai";
import { Result } from "better-result";
import type { DecisionFailure } from "../../../sandbox/src/bridge/domain.ts";
import { text } from "../../../sandbox/src/bridge/ids.ts";
import {
	type ActionAnswer,
	type ChoiceSet,
	choiceIds,
	type ControlPacket,
	DecisionError,
	type InstinctPolicy,
	type InstinctResult,
	MOVEMENT_CHOICE_SET,
	proposalOf,
	type ReadFrame,
} from "./policy.ts";
import { type CallUsage, serviceNotesOf } from "../../../sandbox/src/models/wire.ts";

const ACTION_QUESTION = "action";

export type ClassifierPolicyOptions = {
	models: Pick<Models, "classify">;
	model: ClassifierModel<ClassifierApi>;
	readFrame: ReadFrame;
	/** The limit of one call. A call that passes it fails with `timeout`. */
	timeoutMs?: number;
	/** What is asked and what each answer does. Default: the movement controller's; instinct passes `INSTINCT_CHOICE_SET`. */
	choices?: ChoiceSet;
	/** A test switch (`--stop-hands-back`): a stop on the game screen hands the instruction back to the main model instead of staying in place. The question is unchanged. Off by default. */
	stopHandsBack?: boolean;
};

/** The same question on every call, in every scene, with the choices of the set. The screen is not asked: the mod reports it. */
const questionsOf = (choices: ChoiceSet): ClassifierContext["questions"] => ({
	[ACTION_QUESTION]: {
		type: "choice",
		instructions: "Which one short control best follows the instruction in this picture?",
		criteria: choices.criteria,
	},
});

export const MOVEMENT_QUESTIONS = questionsOf(MOVEMENT_CHOICE_SET);

/**
 * What the call may know (ADR-0030): the instruction, what is held, the last outcomes, the screen kind, a health drop the HUD showed since the
 * last call and, on runs that switch them on, the height grid, the crosshair target and the entities in view. The frame goes in `images`.
 * Without a drop and with none of the reads the state is exactly what it was before they existed.
 */
export function controlContext(packet: ControlPacket, frame: Uint8Array, choices: ChoiceSet = MOVEMENT_CHOICE_SET): ClassifierContext {
	const held = packet.input.running === null ? "nothing" : `${packet.input.running}, ${packet.input.remainingMs} ms left`;
	const state: ClassifierContext["state"] = { objective: packet.instruction, screen: packet.screen, input_held: held, last_outcomes: [...packet.outcomes] };

	if (packet.damage !== null) state.health = `dropped from ${packet.damage.from} to ${packet.damage.to}`;

	if (packet.heightGrid !== null) state.height_grid = packet.heightGrid;

	if (packet.crosshair !== null) state.crosshair = packet.crosshair;

	if (packet.entities !== null) state.entities_in_view = packet.entities;

	return {
		state,
		images: [{ type: "image", data: Buffer.from(frame).toString("base64"), mimeType: "image/png" }],
		questions: questionsOf(choices),
	};
}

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

function choiceOf<T extends string>(answers: ClassifierResult["answers"], id: string, allowed: readonly T[]): Result<{ choice: T; probability: number | null; answer: ClassifierChoiceAnswer }, DecisionError> {
	const answer: ClassifierAnswer | undefined = answers[id];

	if (answer?.type !== "choice") return parseError(`no ${id} answer`);
	const choice = allowed.find((option) => option === answer.choice);

	if (choice === undefined) return parseError(`no valid ${id} answer`);
	const probability = answer.probabilities[choice] ?? answer.confidence;

	return Result.ok({ choice, probability: Number.isFinite(probability) ? probability : null, answer });
}

const answerOf = (result: ClassifierResult, answer: ClassifierChoiceAnswer): ActionAnswer => {
	const notes = serviceNotesOf(result);

	return { probabilities: answer.probabilities, confidence: notes?.confidence[ACTION_QUESTION] ?? null, resolvedModel: notes?.resolvedModel ?? null, provider: notes?.provider ?? null };
};

/** The mapping of the action answer to a result. A hand-back wins over a move. */
export function resultOf(packet: ControlPacket, result: ClassifierResult, choices: ChoiceSet = MOVEMENT_CHOICE_SET, stopHandsBack = false): Result<InstinctResult, DecisionError> {
	const usage = usageOf(result);
	const action = choiceOf(result.answers, ACTION_QUESTION, choiceIds(choices));

	if (action.isErr()) return Result.err(new DecisionError({ why: action.error.why, message: action.error.message, usage: usage ?? undefined }));
	const { choice, probability } = action.value;
	const answer = answerOf(result, action.value.answer);
	const handBack = (reason: "not-movement" | "unsure", why: string): Result<InstinctResult, DecisionError> => Result.ok({ kind: "hand-back", reason, why: text(why, 120), usage, answer });

	if (choice === "not-movement") return handBack("not-movement", "the controller says this is not a movement situation");

	if (choice === "ask-main") return handBack("unsure", "the controller asks the main model");

	if (packet.screen !== "game" && choice !== "stop") return handBack("not-movement", `the ${packet.screen} screen is open`);

	if (stopHandsBack && packet.screen === "game" && choice === "stop") return handBack("unsure", "the controller stopped");

	const intent = choices.intents[choice];

	if (intent === undefined) return Result.err(new DecisionError({ why: "parse", message: `no intent for ${choice}`, usage: usage ?? undefined }));

	return Result.ok({ kind: "act", proposal: proposalOf(choice, intent), confidence: probability, usage, answer });
}

/** The movement controller or instinct on any pi-ai classifier backend: the Decider, the Haiku mock, or an ordinary model behind structured outputs. */
export function classifierPolicy(options: ClassifierPolicyOptions): InstinctPolicy {
	const { models, model, readFrame, timeoutMs, choices = MOVEMENT_CHOICE_SET, stopHandsBack = false } = options;

	return {
		async propose(packet, signal) {
			if (signal.aborted) return Result.err(new DecisionError({ why: signal.reason instanceof Error && signal.reason.name === "TimeoutError" ? "timeout" : "aborted", message: "aborted before the call" }));
			const result = await models.classify(model, controlContext(packet, readFrame(packet.image), choices), { signal, timeoutMs });

			if (result.stopReason !== "stop") return Result.err(new DecisionError({ why: failureOf(result, signal), message: result.errorMessage ?? `classify ended with ${result.stopReason}`, usage: usageOf(result) ?? undefined }));

			return resultOf(packet, result, choices, stopHandsBack);
		},
	};
}
