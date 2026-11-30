import type { JsonValue } from "@earendil-works/chord";
import { defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { JsonSchema } from "../models/structured-output.ts";
import { spanId } from "../trace.ts";
import type { LoopContext } from "./context.ts";

/** How many answers a fork may give that are not taken before it ends with a model error. */
const MAX_FORK_ANSWER_ATTEMPTS = 3;

/** The longest answer a fork may give, in characters of text or of JSON. */
const MAX_FORK_ANSWER_CHARS = 48_000;

/** What a fork answers when its task gives no schema. */
const TEXT_ANSWER: JsonSchema = { type: "string" };

/** Why a fork's answer cannot go back to its caller: longer than `MAX_FORK_ANSWER_CHARS` as JSON, or not fitting its schema (text when it has none); null when it can. */
const answerProblem = (answer: JsonValue, schema: JsonSchema = TEXT_ANSWER): string | null => {
	if (JSON.stringify(answer).length > MAX_FORK_ANSWER_CHARS) return `the answer is longer than ${MAX_FORK_ANSWER_CHARS} characters as JSON`;
	const [first] = Value.Errors(schema, answer);

	return first === undefined ? null : `it does not fit ${schema === TEXT_ANSWER ? "text" : "the schema"} at ${first.instancePath === "" ? "its root" : first.instancePath}: ${first.message}`;
};

/** The fork_answer tool: a fork's one way to end with its answer to the program that asked for it; one not taken is refused, and the fork ends after `MAX_FORK_ANSWER_ATTEMPTS` of them. */
export const forkAnswerTool = (loop: LoopContext) =>
	defineTool({
		name: "fork_answer",
		callers: ["model"],
		description: "Ends this fork with its final answer to the calling program: text, or JSON that fits the schema the task gives.",
		parameters: Type.Object({ answer: Type.Unsafe<JsonValue>({ description: "The answer: text, or JSON that fits the task's schema" }) }),
		execute: async ({ answer }, api) => {
			const task = loop.subagents.forkTasks.get(api.conversationId);

			if (task === undefined) return { output: [{ type: "text", text: "ToolDisabled: this is not a fork" }], isError: true };
			const problem = answerProblem(answer, task.schema);

			if (problem !== null) {
				const refused = (loop.subagents.refusedAnswers.get(api.conversationId) ?? 0) + 1;

				loop.subagents.refusedAnswers.set(api.conversationId, refused);

				if (refused < MAX_FORK_ANSWER_ATTEMPTS) return { output: [{ type: "text", text: `the answer was not taken: ${problem}` }], isError: true };
				loop.subagents.finishedForks.add(api.conversationId);
				await loop.options.runtime.forkAnswer(task.fork, { ok: false, error: `the fork gave ${refused} answers that were not taken; the last: ${problem}` });

				return { output: [{ type: "text", text: `the answer was not taken, and this fork has ended: ${problem}` }], isError: true, control: { terminate: true } };
			}

			loop.subagents.finishedForks.add(api.conversationId);
			const at = new Date().toISOString();
			await loop.options.runtime.trace({
				execution: null,
				span: spanId(),
				parent: loop.sideTurns.get(api.conversationId) ?? task.parent,
				kind: "tool-call",
				name: "fork_answer",
				start: at,
				end: at,
				status: "ok",
				attrs: { fork: task.fork },
			});
			await loop.options.runtime.forkAnswer(task.fork, { ok: true, value: answer });

			return { output: [{ type: "text", text: "answered" }], control: { terminate: true } };
		},
	});
