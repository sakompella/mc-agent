import type { ConversationId, ToolExecutionResult } from "@earendil-works/pi-durable";
import { Result } from "better-result";
import { type Json, spanId } from "../trace.ts";
import type { ToolName } from "../tool-names.ts";
import { type LoopContext, turnOf } from "./context.ts";

/** The longest tool result the model gets, in characters. A longer one is cut, and the result says how much was cut. */
const MAX_RESULT_CHARS = 20_000;

/** `text` cut at `MAX_RESULT_CHARS`, the cut saying how much went and, for a bash command, the `log` that has its whole output. */
const clip = (text: string, log?: string): string =>
	text.length <= MAX_RESULT_CHARS ? text : `${text.slice(0, MAX_RESULT_CHARS)}\n[${text.length - MAX_RESULT_CHARS} more characters cut${log === undefined ? "" : `; the whole output is in ${log}`}]`;

/** What a tool call answers: the text the model gets, whether it went well, the attributes of its trace span, and for a bash command the log of its whole output. */
export type ToolDone = { text: string; ok: boolean; attrs?: Record<string, Json>; log?: string };

/** A tool call that started at `start` and ends now: its span, its tool, its conversation, whether it went well and its span's attributes. */
export type ToolCallSpan = { span: string; name: string; conversation: ConversationId; start: string; ok: boolean; attrs: Record<string, Json> };

/** Traces a tool call that started at `start` and ends now, under its conversation's current turn. */
export const traceToolCall = (loop: LoopContext, call: ToolCallSpan): Promise<void> =>
	loop.options.runtime.trace({
		execution: null,
		span: call.span,
		parent: turnOf(loop, call.conversation),
		kind: "tool-call",
		name: call.name,
		start: call.start,
		end: new Date().toISOString(),
		status: call.ok ? "ok" : "error",
		attrs: call.attrs,
	});

/** Runs one tool call as a span under the current turn, and traces it with its status. A call that throws is an error result. */
export const traced = async (loop: LoopContext, tool: ToolName | "compact" | "task" | "act", run: (span: string) => Promise<ToolDone>, conversation: ConversationId): Promise<ToolExecutionResult> => {
	const span = spanId();
	const start = new Date().toISOString();
	const done = (await Result.tryPromise(() => run(span))).match({ ok: (value): ToolDone => value, err: ({ message }): ToolDone => ({ text: message, ok: false, attrs: { error: message } }) });

	await traceToolCall(loop, { span, name: tool, conversation, start, ok: done.ok, attrs: done.attrs ?? {} });

	return { output: [{ type: "text", text: clip(done.text, done.log) }], isError: !done.ok };
};
