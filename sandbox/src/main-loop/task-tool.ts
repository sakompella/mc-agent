import type { JsonValue } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { type Static, Type } from "typebox";
import { deliver, type LoopContext } from "./context.ts";
import { type ToolDone, traced } from "./tool-call.ts";
import { taskText } from "./event-text.ts";
import { subagentTask } from "./prompts.ts";
import { runTaskTurn, startChild, type TaskChild, type TaskEnd } from "./subagents.ts";
import { aborting } from "./turn-trace.ts";

const TASK_STARTED = [
	"The task is working in the background. You will be notified automatically when it finishes.",
	"DO NOT sleep, poll for progress, ask the task for status, or duplicate this task's work — avoid working with the same files or topics it is using.",
	"Work on non-overlapping tasks, or end your turn.",
].join("\n");

const TASK_UPDATED = [
	"Additional context sent to the running background task.",
	"The task is still working in the background. You will be notified automatically when it finishes.",
	"DO NOT sleep, poll for progress, ask the task for status, or duplicate this task's work — avoid working with the same files or topics it is using.",
	"Work on non-overlapping tasks, or end your turn.",
].join("\n");

/** The task tool's description: opencode 1.19.5's, without subagent types, with `fork`. */
const TASK_DESCRIPTION = `Launch a new agent to handle complex, multistep tasks autonomously. It works in a sandbox container of its own on the same /work, with read, write, edit and bash. It can read the game's state but not control the player, chat or send notes.

When NOT to use the task tool:
- If you want to read a specific file path, use the read tool instead, to find the match more quickly
- If you are searching for code within a specific file or set of 2-3 files, use the read tool instead, to find the match more quickly

Usage notes:
1. Launch multiple agents concurrently whenever possible, to maximize performance; to do that, use a single message with multiple tool uses
2. Once you have delegated work to an agent, do not duplicate that work yourself. Continue with non-overlapping tasks, or wait for the result. For background tasks, you will be notified automatically when the result is ready.
3. When the agent is done, it will return a single message back to you. The output includes a task_id you can reuse later to continue the same subagent session.
4. Each agent invocation starts with a fresh context unless you provide task_id to resume the same subagent session (which continues with its previous messages and tool outputs), or set fork to start it with a copy of your conversation up to now. When starting fresh, your prompt should contain a highly detailed task description for the agent to perform autonomously and you should specify exactly what information the agent should return back to you in its final and only message to you.
5. The agent's outputs should generally be trusted
6. Clearly tell the agent whether you expect it to write code or just to do research (file reads, searches, game state reads), since it is not aware of your intent. Tell it how to verify its work if possible.
7. A subagent cannot ask you anything while it works: one that needs something says so in its answer, and you resume it with task_id.

Background mode: background=true launches the subagent asynchronously and returns immediately. Foreground is the default; use it when you need the result before continuing. Use background only for independent work that can run while you continue elsewhere. You will be notified automatically when it finishes.`;

const TaskArgs = Type.Object({
	description: Type.String({ description: "A short (3-5 words) description of the task" }),
	prompt: Type.String({ description: "The task for the agent to perform" }),
	task_id: Type.Optional(
		Type.String({
			description:
				"This should only be set if you mean to resume a previous task (you can pass a prior task_id and the task will continue the same subagent session as before instead of creating a fresh one)",
		}),
	),
	fork: Type.Optional(Type.Boolean({ description: "Start the agent with a copy of your conversation up to now instead of a fresh context; only for a new task. Default false" })),
	background: Type.Optional(Type.Boolean({ description: "Run the agent in the background. You will be notified when it completes. DO NOT sleep, poll, or proactively check on its progress" })),
});

type TaskArgs = Static<typeof TaskArgs>;

/** The task tool's name, description and parameters. */
export const TASK_DECLARATION = { name: "task", description: TASK_DESCRIPTION, parameters: TaskArgs };

/** A foreground task call's answer: the end of the child's turn, which an abort of the call cancels. */
const answerOf = async (loop: LoopContext, child: TaskChild, turn: Promise<TaskEnd>, attrs: ToolDone["attrs"], signal: AbortSignal | undefined): Promise<ToolDone> => {
	const cancel = () => void aborting(loop, child.conversation);

	signal?.addEventListener("abort", cancel, { once: true });

	try {
		const end = await turn;

		return end.state === "completed" ? { text: taskText(child.id, "completed", end.text), ok: true, attrs } : { text: end.text, ok: false, attrs };
	} finally {
		signal?.removeEventListener("abort", cancel);
	}
};

/**
 * The task tool, after opencode 1.19.5's: starts a child, fresh with `tools` or forked, or resumes one by `task_id`, and answers with its answer, or at once with
 * `background`, the end then arriving as a message. Only the main conversation starts children; a forked child keeps the tool, and its calls are refused.
 */
export const openTaskTool = (loop: LoopContext, tools: readonly ToolRegistration[]) => {
	const { options } = loop;

	/** A task call that resumes a child whose turn still runs: the prompt steers that turn. */
	const steer = async (known: TaskChild, prompt: string): Promise<ToolDone> => {
		await known.conversation.submit({ type: "input", content: prompt, whenBusy: "steer", requestId: `${known.id}-${++known.prompts}` }, context);

		return { text: taskText(known.id, "running", TASK_UPDATED, "Background task updated"), ok: true, attrs: { task: known.id, background: true } };
	};

	const run = async (args: TaskArgs, span: string, signal: AbortSignal | undefined): Promise<ToolDone> => {
		if (args.fork === true && args.task_id !== undefined) return { text: "fork starts a new task: it can't be given with task_id.", ok: false };
		const known = args.task_id === undefined ? undefined : loop.subagents.tasks.get(args.task_id);

		if (known?.state === "running") return steer(known, args.prompt);

		if (known?.state === "finishing") return { text: `Task ${known.id} is ending its turn: resume it once its end arrives.`, ok: false };
		const startEnv = options.startForkEnv;

		if (startEnv === undefined) return { text: "No environment is configured for subagents.", ok: false };
		const release = options.runtime.forks.slot();

		if (release === null) return { text: "No free subagent slot: wait for a running subagent to end.", ok: false };
		let child: TaskChild;

		try {
			child = known ?? (await startChild(loop, args.description, args.fork === true, span, tools, [...tools, taskTool]));
		} catch (error) {
			release();
			throw error;
		}

		child.parent = span;
		const number = ++child.prompts;
		const turn = runTaskTurn(loop, child, known === undefined ? subagentTask(args.prompt) : args.prompt, number, startEnv, release);
		const attrs = { task: child.id, background: args.background === true, fork: args.fork === true, resumed: known !== undefined };

		child.turn = turn;

		/** The turn's end, also when it threw, which only the end of its container can: logged, and the end the main conversation hears. */
		const ended = turn.catch((error: Error): TaskEnd => {
			console.error(`main loop: task ${child.id}, turn ${number}: ${error.message}`);

			return { state: "error", text: `Subagent failed (task_id: ${child.id}): ${error.message}` };
		});

		if (args.background !== true) return answerOf(loop, child, ended, attrs, signal);
		void ended
			.then((end) => (loop.postRun === null ? deliver(loop, { kind: "task-ended", task: child.id, description: args.description, turn: number, end }) : undefined))
			.catch((error: Error) => console.error(`main loop: task ${child.id}'s end did not reach the main conversation: ${error.message}`));

		return { text: taskText(child.id, "running", TASK_STARTED, "Background task started"), ok: true, attrs };
	};

	const taskTool: ToolRegistration<typeof TaskArgs, JsonValue> = defineTool({
		...TASK_DECLARATION,
		executionMode: "parallel",
		execute: (args, api, { abortSignal }) =>
			traced(
				loop,
				"task",
				async (span): Promise<ToolDone> =>
					api.conversationId === loop.root().id ? run(args, span, abortSignal) : { text: "Subagents can't start subagents: only the main agent can use the task tool.", ok: false },
				api.conversationId,
			),
	});

	return taskTool;
};
