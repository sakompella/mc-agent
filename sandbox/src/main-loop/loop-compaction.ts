import type { AssistantMessage, Message, Model, Models } from "@earendil-works/pi-ai";
import { calculateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { CompactionTask, type ConversationId, defineExtension, defineTool, type Extension, hook, ProviderDoc, type ToolRegistration } from "@earendil-works/pi-durable";
import { compact, CompactArgs, compactDescription } from "../compact-tool.ts";
import { compactionFor, gameSummary, pinObjective, reportingSummaries } from "../compaction.ts";
import { spanId } from "../trace.ts";
import { deliver, type LoopContext, turnOf } from "./context.ts";
import { traced } from "./tool-call.ts";
import { duration } from "./prompts.ts";
import { failed, usageAttrs } from "./turn-trace.ts";

/** When to ask the model to compact: `due` at the first response above `startTokens` of context, and again only after the context was `compacted`. */
export type Nudges = { due(tokens: number): boolean; compacted(): void };

export const openNudges = (startTokens: number): Nudges => {
	let armed = true;

	return {
		due: (tokens) => {
			if (!armed || tokens <= startTokens) return false;
			armed = false;

			return true;
		},
		compacted: () => {
			armed = true;
		},
	};
};

/**
 * The main conversation's compaction: pi-durable's thresholds (`compactionFor`) over the run spec's, the summary's prompt, and with `shelley` the compact tool and the
 * message that asks for it. `sent` is what the model is sent of a conversation's messages, which the compact tool's index sizes.
 */
export type LoopCompaction = {
	/** The thresholds pi-durable compacts at: with `shelley` only at the blocking one, the compaction being the model's own job before it. */
	readonly settings: ReturnType<typeof compactionFor>;
	/** The main conversation's compact tool, with `shelley`. */
	readonly tools: readonly ToolRegistration[];
	/** The game summary, unless the prompt is `stock`. */
	readonly extensions: readonly Extension[];
	/** `models` with each summary traced as a `compaction` line under the newest turn of the conversation it summarizes. */
	readonly models: Models;
	/** The messages a request of `conversation` is sent: with `stock`, the main one's with the objective pinned (`pinObjective`). */
	request(messages: readonly Message[], conversation: ConversationId): readonly Message[];
	/** Hears a reply of the main conversation before the post-run turn: past the background start, it asks the model to compact. */
	replied(message: AssistantMessage): void;
};

export const openCompaction = (loop: LoopContext, mainModel: Model<string>, sent: (messages: readonly Message[]) => readonly Message[]): LoopCompaction => {
	const { options } = loop;
	const compaction = compactionFor(mainModel.contextWindow, options.compaction);
	const shelley = options.compaction?.prompt === "shelley";
	const game = options.compaction?.prompt !== "stock";
	const nudges = shelley ? openNudges(mainModel.contextWindow - compaction.reserveTokens - compaction.backgroundTokens) : null;
	let contextNudges = 0;

	const compacted = (): void => {
		nudges?.compacted();
		loop.states.forget(loop.root().id);
	};

	/** The conversation, the main one, a task child or a fork, whose provider session is `sessionId`; none for one not found. */
	const conversationOf = async (sessionId: string | undefined): Promise<ConversationId | null> => {
		const { children, forkConversations } = loop.subagents;

		for (const id of [loop.root().id, ...children.keys(), ...[...forkConversations].map((fork) => fork.id)])
			if (sessionId !== undefined && (await loop.harness().snapshot(ProviderDoc, id, context))?.sessionId === sessionId) return id;

		return null;
	};

	const compactTool = defineTool({
		name: "compact",
		description: compactDescription(compaction.keepRecentTokens),
		parameters: CompactArgs,
		execute: (args, api, hookContext) =>
			traced(loop, "compact", () => compact(args, { conversation: loop.root(), keepRecentTokens: compaction.keepRecentTokens, sent, compacted }, api.callId, hookContext), api.conversationId),
	});

	const writer = game ? options.summaryWriter : undefined;
	const summaryModel = writer === undefined ? mainModel : options.models.getModel(writer.model.provider, writer.model.modelId);

	if (summaryModel === undefined) throw new Error(`the compaction summaries' model ${writer?.model.provider}/${writer?.model.modelId} is not among the models`);

	const summaries = (): Extension => {
		const run = { objective: options.objective, timeLeft: () => duration(Math.max(0, Math.ceil(options.leftMs() / 1000))) || "none" };
		const maxTokens = Math.min(Math.floor(0.8 * compaction.reserveTokens), summaryModel.maxTokens);
		const by = writer ?? { model: options.model, effort: options.effort };

		return defineExtension({
			name: "game-summary",
			hooks: [
				hook(CompactionTask, {
					beforeCompact: async (summarized, api, hookContext) => {
						if (api.conversationId !== loop.root().id) return undefined;
						const sessionId = (await api.snapshot(ProviderDoc, api.conversationId, hookContext))?.sessionId;

						return gameSummary(summarized.messages, run, { models: api.models, model: by.model, effort: by.effort ?? "medium", maxTokens, sessionId }, hookContext);
					},
				}),
			],
		});
	};

	return {
		settings: shelley ? { ...compaction, backgroundTokens: 0 } : compaction,
		tools: shelley ? [compactTool] : [],
		extensions: game ? [summaries()] : [],
		models: reportingSummaries(options.models, async ({ message, start, end, sessionId }) => {
			const conversation = await conversationOf(sessionId);

			if (conversation === loop.root().id) compacted();

			return options.runtime.trace({
				execution: null,
				span: spanId(),
				parent: conversation === null ? null : turnOf(loop, conversation),
				kind: "compaction",
				name: "summary",
				start: start.toISOString(),
				end: end.toISOString(),
				status: failed(message) ? "error" : "ok",
				attrs: {
					alias: writer?.alias ?? options.alias,
					model: message.model,
					stopReason: message.stopReason,
					latencyMs: end.getTime() - start.getTime(),
					playedMs: options.segmentPlayedMs(),
					tokens: usageAttrs(message),
					cost: (writer === undefined ? options.priced : writer.priced) === false ? null : message.usage.cost.total,
					error: message.errorMessage ?? null,
				},
			});
		}),
		request: (messages, conversation) => (game || conversation !== loop.root().id ? messages : pinObjective(messages, options.objective)),
		replied: (message) => {
			const tokens = calculateContextTokens(message.usage);

			if (tokens > 0 && nudges?.due(tokens) === true) void deliver(loop, { kind: "context", tokens, nudge: ++contextNudges });
		},
	};
};
