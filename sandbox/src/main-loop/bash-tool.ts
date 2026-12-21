import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { type Conversation, type ConversationId, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { type Static, Type } from "typebox";
import { BASH_WAIT_MS, type EndedBash, endedQuietlyWithOne, endedText, openBashCommands } from "../bash.ts";
import type { LoopContext } from "./context.ts";
import { type ToolDone, traced } from "./tool-call.ts";
import { eventText } from "./event-text.ts";

const bashDescription = (waitS: number): string =>
	`Runs a bash command in /work in the sandbox and waits up to ${waitS} s. A command that ends by then answers with its exit code and its output, the start and the end of a long one with a line saying how much was cut; exit code 1 with no output (a grep that found nothing) answers \`no output (exit 1)\`. One still running answers \`running, id N\`, and its end (exit code and output) arrives later as a message that wakes you: after starting a long command, end your turn and wait for that message instead of polling with \`sleep N; tail\`. \`async: true\` answers \`running, id N\` at once. A command's whole output goes to /work/.bash/N.log, which you can read while it runs. A process a command starts with \`&\` or nohup goes on after the command ends; the answer lists its PID. Everything still running ends with the run. Stop a command or such a process with kill or pkill. \`timeout\` (seconds) kills the command after that long, and its answer says so; everything it wrote is in the log, and a program piped into tail, head or grep gets to write what it has first. The exit code of a pipeline is its last stage's; when the command exits 0 but an earlier stage of its last pipeline exited non-zero (other than 141, SIGPIPE, as when head stops reading), the output ends with a line naming it.`;

const BashArgs = Type.Object({
	command: Type.String({ minLength: 1, description: "Bash command to execute" }),
	timeout: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Timeout in seconds (optional, no default timeout)" })),
	async: Type.Optional(Type.Boolean({ description: "default false" })),
});

/** The bash tool's name, description and parameters, for a run whose bash calls wait `waitMs` for their command. */
export const bashDeclaration = (waitMs: number) => ({ name: "bash", description: bashDescription(waitMs / 1000), parameters: BashArgs });

/** Where the end of a bash command goes: into the main conversation as an event, or into the fork or task child that ran it while its turn runs; answers whether it went in. */
const endedIn = async (loop: LoopContext, conversation: ConversationId | undefined, record: EndedBash, left: readonly number[]): Promise<boolean> => {
	if (conversation === loop.root().id) return loop.submit({ kind: "bash-ended", record, left });
	const { children, forkConversations, finishedForks } = loop.subagents;
	const child = conversation === undefined ? undefined : children.get(conversation);

	const steer = (into: Pick<Conversation, "submit">) =>
		into.submit({ type: "input", content: eventText({ kind: "bash-ended", record, left }, loop.options.playedMs), whenBusy: "steer", requestId: `bash-${record.id}` }, context);

	if (child !== undefined) {
		if (!loop.open || child.state !== "running") return false;
		await steer(child.conversation);

		return true;
	}

	const fork = [...forkConversations].find((entry) => entry.id === conversation);

	if (!loop.open || fork === undefined || finishedForks.has(fork.id)) return false;
	await steer(fork);

	return true;
};

/**
 * The bash commands of the main conversation, its forks and its task children (`openBashCommands`), and the bash tool. The tool runs sequentially: a message
 * with a call of it runs all its calls in order, as a command may use what a write or edit before it in the message wrote.
 */
export const openBashTool = (loop: LoopContext) => {
	const { runtime, bashWaitMs = BASH_WAIT_MS } = loop.options;
	/** The conversation of each bash call, by its span, until its command's end went in. */
	const conversations = new Map<string, ConversationId>();

	const commands = openBashCommands({
		records: runtime.layout.bash,
		waitMs: bashWaitMs,
		trace: runtime.trace,
		pause: runtime.pause,
		activity: loop.stops,
		lastInFlight: runtime.bashCalls.end,
		started: (record) => {
			runtime.bashCalls.start(record.span, record.id);
			const conversation = conversations.get(record.parent);
			const task = conversation === undefined ? undefined : (loop.subagents.forkTasks.get(conversation)?.fork ?? loop.subagents.children.get(conversation)?.id);

			if (task !== undefined) runtime.recordForkParent(record.span, task);
		},
		ended: (record, left) => {
			const conversation = conversations.get(record.parent);

			conversations.delete(record.parent);

			return endedIn(loop, conversation, record, left);
		},
	});

	/** A bash call: its command run in the conversation's environment, answered when it ends within the wait, else as running, its end then arriving as a message. */
	const run = async (args: Static<typeof BashArgs>, span: string, api: ToolExecutionApi, signal: AbortSignal | undefined): Promise<ToolDone> => {
		if (api.env === undefined) return { text: "No execution environment in this conversation", ok: false };
		conversations.set(span, api.conversationId);
		const answer = await commands.run(args, span, api.env, signal);
		const { record } = answer;

		if (answer.kind === "ended") conversations.delete(span);

		if (answer.kind === "running")
			return {
				text: await loop.states.withState(
					`running, id ${record.id}. Output so far is in ${record.log}. Its end arrives as a message that wakes you, so end your turn rather than polling it with sleep.`,
					api.conversationId,
				),
				ok: true,
				attrs: { bash: record.id, running: true },
				log: record.log,
			};
		const { status } = answer.record.end;

		return {
			text: await loop.states.withState(endedText(answer.record, answer.left), api.conversationId),
			ok: status.kind === "exited" && (status.code === 0 || endedQuietlyWithOne(answer.record)),
			attrs: { bash: record.id, running: false },
			log: record.log,
		};
	};

	const tool = defineTool({
		...bashDeclaration(bashWaitMs),
		executionMode: "sequential",
		execute: (args, api, { abortSignal }) => traced(loop, "bash", (span) => run(args, span, api, abortSignal), api.conversationId),
	});

	return { commands, tool };
};
