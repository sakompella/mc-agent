import type { Conversation, ConversationId, Harness, ToolExecutionResult } from "@earendil-works/pi-durable";
import { Result } from "better-result";
import type { MainLoopOptions, SandboxEnv } from "../main-loop.ts";
import type { Stops } from "../stops.ts";
import { type Json, spanId } from "../trace.ts";
import type { ToolName } from "../tool-names.ts";
import type { MainLoopEvent } from "./event-text.ts";
import type { PostRunPhase } from "./post-run.ts";
import type { StateDumps } from "./state-dumps.ts";
import type { Subagents } from "./subagents.ts";

/**
 * What the main loop's tools, subagents, compaction and post-run turn share: the loop's options, its conversations, the spans their tool calls hang
 * under, the state dumps sent to them, and the loop's own state.
 */
export type LoopContext = {
	readonly options: MainLoopOptions;
	/** The harness and the main conversation, which open after the tools are made and before any of them runs. */
	readonly harness: () => Harness;
	readonly root: () => Conversation;
	/** The span of the main conversation's newest turn, which its tool calls hang under. */
	turn: string | null;
	/** The newest turn of each fork and task child, which its tool calls hang under. */
	readonly sideTurns: Map<ConversationId, string>;
	/** The conversations whose model request is out, and since when: a turn the run stops during has no reply to make its span from. */
	readonly requesting: Map<ConversationId, Date>;
	readonly subagents: Subagents;
	readonly stops: Stops;
	readonly states: StateDumps;
	/** False once the loop stops: no event goes in, and no fork or task child starts a turn. */
	open: boolean;
	/** The post-run turn, once it started. */
	postRun: PostRunPhase | null;
	/** Puts an event into the main conversation unless the loop is stopping; answers whether it did. */
	readonly submit: (event: MainLoopEvent) => Promise<boolean>;
	/** The main conversation's live environment: one that ended is replaced by a fresh one. */
	readonly currentEnv: () => SandboxEnv | Promise<SandboxEnv>;
};

/** Puts an event into the main conversation unless the loop is stopping. */
export const deliver = async (loop: LoopContext, event: MainLoopEvent): Promise<void> => void (await loop.submit(event));

/** The span a tool call or event of `conversation` hangs under: its newest turn. */
export const turnOf = (loop: LoopContext, conversation: ConversationId): string | null => loop.sideTurns.get(conversation) ?? loop.turn;

/** No conversation, the main one or a fork, starts a model call or a tool call while the run is paused, except in the post-run turn. */
export const unpaused = async (loop: LoopContext, signal: AbortSignal | undefined): Promise<void> => {
	if (loop.postRun !== null) return;
	await loop.options.runtime.pause.resumed(signal);
	signal?.throwIfAborted();
};

/** The longest tool result the model gets, in characters. A longer one is cut, and the result says how much was cut. */
export const MAX_RESULT_CHARS = 20_000;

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
