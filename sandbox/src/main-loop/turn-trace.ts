import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import { spanId } from "../trace.ts";
import type { LoopContext } from "./context.ts";

/** A reply's tokens as a trace line's attributes say them. */
export const usageAttrs = ({ usage }: Pick<AssistantMessage, "usage">) => ({
	input: usage.input,
	output: usage.output,
	cacheRead: usage.cacheRead,
	cacheWrite: usage.cacheWrite,
	reasoning: usage.reasoning ?? null,
});

/** What a turn of `conversation` is named in the trace, and the task child it is a turn of, if any. */
const turnName = (loop: LoopContext, conversation: ConversationId) => {
	const child = loop.subagents.children.get(conversation);

	return { name: conversation === loop.root().id ? "main" : child === undefined ? "fork" : "task", child };
};

/** Aborts `conversation`. A model request of it still out then has no reply to make its span from, so it is traced as a turn with status `aborted` and the time it had waited. */
export const aborting = async (loop: LoopContext, conversation: Pick<Conversation, "id" | "abort">): Promise<void> => {
	await conversation.abort(context);
	const start = loop.requesting.get(conversation.id);

	if (start === undefined) return;
	loop.requesting.delete(conversation.id);
	const end = new Date();
	const { name, child } = turnName(loop, conversation.id);

	await loop.options.runtime.trace({
		execution: null,
		span: spanId(),
		parent: loop.subagents.forkTasks.get(conversation.id)?.parent ?? child?.parent ?? null,
		kind: "turn",
		name,
		start: start.toISOString(),
		end: end.toISOString(),
		status: "aborted",
		attrs: {
			alias: loop.options.alias,
			model: loop.options.model.modelId,
			stopReason: "aborted",
			latencyMs: end.getTime() - start.getTime(),
			playedMs: loop.options.segmentPlayedMs(),
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: null },
			cost: loop.options.priced === false ? null : 0,
			error: "the model request was aborted before it answered",
			toolCalls: [],
			task: child?.id ?? null,
		},
	});
};

/** Whether a reply failed: it ended with an error or was aborted. */
export const failed = ({ stopReason }: Pick<AssistantMessage, "stopReason">): boolean => stopReason === "error" || stopReason === "aborted";

/** Traces `message`, a reply of `conversation` that came at `end`, as the turn `span`, under the call that started its fork or task child, or for the main conversation under the post-run turn while it runs. */
export const traceTurn = async (loop: LoopContext, span: string, message: AssistantMessage, conversation: ConversationId, end: Date): Promise<void> => {
	const { name, child } = turnName(loop, conversation);
	const main = conversation === loop.root().id ? (loop.postRun?.span ?? null) : null;

	await loop.options.runtime.trace({
		execution: null,
		span,
		parent: loop.subagents.forkTasks.get(conversation)?.parent ?? child?.parent ?? main,
		kind: "turn",
		name,
		start: new Date(end.getTime() - (message.durationMs ?? 0)).toISOString(),
		end: end.toISOString(),
		status: failed(message) ? "error" : "ok",
		attrs: {
			alias: loop.options.alias,
			model: message.model,
			stopReason: message.stopReason,
			latencyMs: message.durationMs ?? null,
			playedMs: loop.options.segmentPlayedMs(),
			tokens: usageAttrs(message),
			cost: loop.options.priced === false ? null : message.usage.cost.total,
			error: message.errorMessage ?? null,
			toolCalls: message.content.flatMap((block) => (block.type === "toolCall" ? [block.name] : [])),
			task: child?.id ?? null,
		},
	});
};
