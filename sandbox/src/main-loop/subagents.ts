import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Conversation, ConversationId, ToolRegistration } from "@earendil-works/pi-durable";
import type { ForkTask } from "../fork.ts";
import type { SandboxEnv } from "../main-loop.ts";
import type { LoopContext } from "./context.ts";
import { forkPrompt } from "./prompts.ts";
import { applyToolPolicy } from "./tool-policy.ts";
import { aborting } from "./turn-trace.ts";

/** How a task child's turn ended: its answer, the last text of its last reply, or why it has none. */
export type TaskEnd = { state: "completed" | "error"; text: string };

/**
 * A subagent the task tool started: its task id, its conversation, the container of its turn in progress, that turn's end until its container is gone, the
 * span of the task call that started or resumed it, and how many prompts it got. `state` is `running` while its turn runs, `finishing` from the turn's end
 * until its container is gone, and `idle` between turns: only a running child is steered, and only an idle one starts a turn.
 */
export type TaskChild = {
	id: string;
	description: string;
	conversation: Conversation;
	env: SandboxEnv | null;
	state: "idle" | "running" | "finishing";
	turn: Promise<TaskEnd> | null;
	parent: string;
	prompts: number;
};

/**
 * The main conversation's subagents: the task children by task id and by conversation, each kept for the run, to be resumed, and running a container only
 * during a turn; and the forks agent code asked for, each with its task, its container, how many of its answers were refused, and whether it has ended.
 */
export type Subagents = {
	readonly tasks: Map<string, TaskChild>;
	readonly children: Map<ConversationId, TaskChild>;
	readonly forkEnvs: Map<ConversationId, SandboxEnv>;
	readonly forkTasks: Map<ConversationId, ForkTask>;
	readonly forkConversations: Set<Conversation>;
	readonly finishedForks: Set<ConversationId>;
	readonly refusedAnswers: Map<ConversationId, number>;
	/** The forks running, each until it answered and cleaned up. */
	readonly activeForks: Set<Promise<void>>;
};

export const openSubagents = (): Subagents => ({
	tasks: new Map(),
	children: new Map(),
	forkEnvs: new Map(),
	forkTasks: new Map(),
	forkConversations: new Set(),
	finishedForks: new Set(),
	refusedAnswers: new Map(),
	activeForks: new Set(),
});

/** The environment a fork's or task child's tools act in; none while a task child runs no turn. */
export const subagentEnv = ({ forkEnvs, children }: Subagents, conversation: ConversationId): SandboxEnv | undefined => forkEnvs.get(conversation) ?? children.get(conversation)?.env ?? undefined;

/** How a child's turn ended, from its last reply: its last text, or the error it ended with, as opencode says it. */
const taskEnd = async (child: TaskChild): Promise<TaskEnd> => {
	const last = (await child.conversation.context(context)).messages.findLast((message) => message.role === "assistant");

	if (last === undefined || last.stopReason === "aborted") return { state: "error", text: "Task cancelled" };

	if (last.stopReason === "error") return { state: "error", text: `Subagent failed (task_id: ${child.id}): ${last.errorMessage ?? "the model call failed"}` };

	return { state: "completed", text: last.content.findLast((block) => block.type === "text")?.text ?? "" };
};

/** Turn `number` of a child, on `prompt`, in a container started for it and ended with it; `release` frees its slot at the end. While it runs, the run is not at a stop. */
export const runTaskTurn = async (loop: LoopContext, child: TaskChild, prompt: string, number: number, startEnv: () => Promise<SandboxEnv>, release: () => void): Promise<TaskEnd> => {
	const running = loop.stops.begin();

	child.state = "running";

	try {
		child.env = await startEnv();

		if (!loop.open) return { state: "error", text: "Task cancelled" };
		await child.conversation.submit({ type: "input", content: prompt, requestId: `${child.id}-${number}` }, context);
		await child.conversation.waitForIdle(context);
		child.state = "finishing";

		return await taskEnd(child);
	} catch (error) {
		return { state: "error", text: `Subagent failed (task_id: ${child.id}): ${error instanceof Error ? error.message : String(error)}` };
	} finally {
		child.state = "finishing";
		release();
		running();

		try {
			await child.env?.cleanup(context);
		} finally {
			child.env = null;
			child.turn = null;
			child.state = "idle";
		}
	}
};

/**
 * A new child: a fresh conversation with the subagent prompt and `tools`, the file tools and bash, or with `fork` a copy of the main conversation as it is,
 * with `forkTools`, which keep the task tool.
 */
export const startChild = async (
	loop: LoopContext,
	description: string,
	fork: boolean,
	parent: string,
	tools: readonly ToolRegistration[],
	forkTools: readonly ToolRegistration[],
): Promise<TaskChild> => {
	const { options, subagents } = loop;
	const root = loop.root();
	let conversation: Conversation;

	if (fork) {
		const at = (await root.context(context)).entries.at(-1)?.id;

		if (at === undefined) throw new Error("the main conversation has no committed entry to fork");
		conversation = await root.fork(at, { ownership: { kind: "ownerless" }, agent: { tools: forkTools } }, context);
	} else {
		conversation = await loop.harness().createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: { model: options.model, thinkingLevel: options.effort ?? "medium", instructions: options.subagentInstructions ?? options.instructions, tools },
			},
			context,
		);
		await applyToolPolicy(conversation, options.disabled);
	}

	const child: TaskChild = { id: `task-${subagents.tasks.size + 1}`, description, conversation, env: null, state: "idle", turn: null, parent, prompts: 0 };

	subagents.tasks.set(child.id, child);
	subagents.children.set(conversation.id, child);

	return child;
};

/** Runs a fork agent code asked for: a copy of the main conversation as it is, with `tools`, in a container of its own, until it answers with `fork_answer` or ends without. */
const runFork = async (loop: LoopContext, task: ForkTask, tools: readonly ToolRegistration[]): Promise<void> => {
	const { options, subagents } = loop;
	const { runtime } = options;
	const root = loop.root();
	const snapshot = await root.context(context);
	const at = snapshot.entries.at(-1)?.id;

	if (at === undefined) {
		await runtime.forkAnswer(task.fork, { ok: false, error: "the main conversation has no committed snapshot" });

		return;
	}

	const fork = await root.fork(at, { ownership: { kind: "ownerless" }, agent: { tools } }, context);

	if (options.startForkEnv === undefined) throw new Error("fork environment is not configured");
	const forkEnv = await options.startForkEnv();

	subagents.forkTasks.set(fork.id, task);
	subagents.forkEnvs.set(fork.id, forkEnv);
	subagents.forkConversations.add(fork);

	const cancel = () => {
		subagents.finishedForks.add(fork.id);
		void aborting(loop, fork);
	};

	task.signal.addEventListener("abort", cancel, { once: true });

	try {
		if (!loop.open || task.signal.aborted) return;
		await fork.submit({ type: "input", content: forkPrompt(task.task, task.schema), requestId: task.fork }, context);
		await fork.waitForIdle(context);
		await runtime.forkAnswer(task.fork, { ok: false, error: "the fork ended without fork_answer" });
	} finally {
		subagents.finishedForks.add(fork.id);
		subagents.forkConversations.delete(fork);
		await aborting(loop, fork);
		await forkEnv.cleanup(context);
		subagents.forkEnvs.delete(fork.id);
		task.signal.removeEventListener("abort", cancel);
		subagents.forkTasks.delete(fork.id);
		loop.sideTurns.delete(fork.id);
		subagents.refusedAnswers.delete(fork.id);
	}
};

/** Takes the forks agent code asks for, each run with `tools` (`runFork`) and answered as failed if it throws. */
export const listenForks = (loop: LoopContext, tools: readonly ToolRegistration[]): void =>
	loop.options.runtime.forks.listen((task) => {
		const work = runFork(loop, task, tools)
			.catch(async () => loop.options.runtime.forkAnswer(task.fork, { ok: false, error: "the fork failed" }))
			.finally(() => loop.subagents.activeForks.delete(work));

		loop.subagents.activeForks.add(work);
	});
