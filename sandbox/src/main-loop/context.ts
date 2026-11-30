import type { Conversation, ConversationId, Harness } from "@earendil-works/pi-durable";
import type { MainLoopOptions, SandboxEnv } from "../main-loop.ts";
import type { Stops } from "../stops.ts";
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
