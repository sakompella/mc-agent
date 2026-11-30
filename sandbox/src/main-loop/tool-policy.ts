import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { type Conversation, defineDoc, hook, ToolTask } from "@earendil-works/pi-durable";
import { spanId } from "../trace.ts";
import type { ToolName } from "../tool-names.ts";
import { type LoopContext, turnOf, unpaused } from "./context.ts";

/**
 * The tool policy of one conversation: the tools disabled in it. A disabled tool stays in the conversation's tool list, and a call of it
 * returns `ToolDisabled` and does nothing. A fork starts with the policy of the conversation it forks.
 */
export const ToolPolicy = defineDoc<{ disabled: ToolName[] }>({
	kind: "lamo.tool-policy",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({ disabled: [] }),
	checkpointWhen: () => false,
});

/** Sets the tool policy of `conversation`: the tools `disabled` in it. */
export const applyToolPolicy = (conversation: Pick<Conversation, "id" | "commit">, disabled: readonly ToolName[]): Promise<void> =>
	conversation.commit(async (tx) => {
		(await tx.doc(ToolPolicy, conversation.id)).disabled = [...disabled];
	}, context);

/**
 * The before-tool hook: no tool call starts while the run is paused (`unpaused`), and a call is refused as `ToolDisabled`, and traced as refused, when its tool is
 * disabled in its conversation, when its conversation is a fork that has ended or is missing, or when it is a fork's and its tool is not among the fork's tools.
 */
export const toolPolicyHook = (loop: LoopContext) =>
	hook(ToolTask, {
		beforeTool: async (call, api, { abortSignal }) => {
			await unpaused(loop, abortSignal);
			const policy = await api.snapshot(ToolPolicy, api.conversationId, context);

			const fork = loop.subagents.forkTasks.get(api.conversationId);
			const endedFork = api.conversationId !== loop.root().id && !loop.subagents.children.has(api.conversationId) && (fork === undefined || loop.subagents.finishedForks.has(api.conversationId));
			const notSelected = fork !== undefined && call.name !== "fork_answer" && !(fork.tools ?? []).some((name) => name === call.name);

			if (!endedFork && !notSelected && !(policy?.disabled ?? []).some((name) => name === call.name)) return undefined;
			const at = new Date().toISOString();

			await loop.options.runtime.trace({
				execution: null,
				span: spanId(),
				parent: turnOf(loop, api.conversationId),
				kind: "tool-call",
				name: call.name,
				start: at,
				end: at,
				status: "refused",
				attrs: { error: "ToolDisabled", reason: endedFork ? "fork-ended-or-missing" : "tool-policy", conversation: api.conversationId },
			});

			return { block: `ToolDisabled: ${call.name} is disabled in this conversation` };
		},
	});
