import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Context, JsonValue } from "@earendil-works/chord";
import type { AssistantMessage, Message, Models } from "@earendil-works/pi-ai";
import {
	CompactionTask,
	createRegistry,
	defineDoc,
	defineExtension,
	defineTool,
	GenerationTask,
	Harness,
	hook,
	type ModelRef,
	type Storage,
	type ConversationId,
	type ToolExecutionApi,
	type ToolExecutionResult,
	type ToolRegistration,
	ToolTask,
} from "@earendil-works/pi-durable";
import { createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { Result, TaggedError } from "better-result";
import { writeFileSync } from "node:fs";
import { Value } from "typebox/value";
import { type Static, type TObject, type TSchema, type TString, Type } from "typebox";
import type { GameEvent, HelperRead } from "../../mcsdk/src/public.ts";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { BASH_WAIT_MS, type EndedBash, endedText, openBashCommands } from "./bash.ts";
import { helperReadsFact } from "./helper-reads.ts";
import type { ForkTask } from "./fork.ts";
import type { JsonSchema } from "./models/structured-output.ts";
import type { Activity } from "./idle.ts";
import { openStops } from "./stops.ts";
import { carriedTranscript } from "./carry.ts";
import { compactionFor, gameSummary, reportingSummaries } from "./compaction.ts";
import { compact, CompactArgs, compactDescription, nudgeText, openNudges } from "./compact-tool.ts";
import { calculateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { CompactionSettings } from "../../liveeval/src/run-spec.ts";
import { windowImages } from "./image-window.ts";
import type { Death } from "./respawn.ts";
import type { Runtime } from "./runtime.ts";
import { once, runSteps, type Step, type StepFailure } from "./steps.ts";
import { type Json, spanId } from "./trace.ts";
import type { ToolName } from "./tool-names.ts";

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

/** The longest tool result the model gets, in characters. A longer one is cut, and the result says how much was cut. */
export const MAX_RESULT_CHARS = 20_000;

/** How often, at most, a main reply writes the transcript a continued run starts from: a crash loses at most this much of it. */
const CARRY_EVERY_MS = 30_000;

/**
 * What reaches the main conversation as an event: the start of the run or its continuation after a stop (`why` it stopped, and the earlier conversation as `carriedTranscript` gave it), a chat message from the game, a program's note, the end of a bash command that answered `running`, a restart of the sandbox environment, a death,
 * nudge number `nudge` at a stop of the run (`openStops`), with `leftMs` of the run's time left, or, in a run whose compaction is `shelley`, compaction nudge number `nudge` at `tokens` of context.
 */
export type MainLoopEvent =
	| { kind: "run-started" }
	| { kind: "run-continued"; why: string; transcript: string }
	| { kind: "nudge"; nudge: number; leftMs: number }
	| { kind: "chat"; event: Extract<GameEvent, { kind: "chat" }> }
	| { kind: "note"; event: Extract<GameEvent, { kind: "note" }> }
	| { kind: "bash-ended"; record: EndedBash }
	| { kind: "env-restarted"; restart: number }
	| { kind: "death"; death: Death }
	| { kind: "context"; tokens: number; nudge: number };

const deathText = ({ frame, respawn }: Death): string => {
	const seen = frame === null ? "You died. No frame of the death screen was kept." : `You died. The death screen is frame ${frame}.`;

	const pressed = respawn.ok ? "The runtime pressed respawn." : `The runtime's respawn press failed: ${respawn.error.kind}.`;

	return `${seen} ${pressed}`;
};

const ranS = ({ startedAt, end }: EndedBash): string => ((Date.parse(end.at) - Date.parse(startedAt)) / 1000).toFixed(1);

/** An event's text, with the time it happened in front, given `playedMs` played by then; an event that carries no time of its own happened as it is put in. */
const eventText = (event: MainLoopEvent, playedMs: (agoMs: number) => number): string => {
	const nowMs = Date.now();
	const at = (time: string, text: string): string => timed(time, playedMs(Math.max(0, nowMs - Date.parse(time))), text);
	const now = new Date(nowMs).toISOString();

	switch (event.kind) {
		case "run-started":
			return at(now, RUN_STARTED);
		case "run-continued":
			return at(now, runContinued(event.why, event.transcript));
		case "chat":
			return at(event.event.time, event.event.sender === null ? `Server message: ${event.event.text}` : `Chat from ${event.event.sender}: ${event.event.text}`);
		case "note":
			return at(event.event.time, `Note from ${event.event.program ?? event.event.execution}: ${event.event.text}`);
		case "bash-ended":
			return at(event.record.end.at, `bash ${event.record.id} ended: ran ${ranS(event.record)} s, ${endedText(event.record)}`);
		case "env-restarted":
			return at(now, "The sandbox environment had ended, and a fresh one started: every process that ran in it was killed. /work is kept.");
		case "death":
			return at(event.death.at, deathText(event.death));
		case "nudge":
			return at(now, `The run is still going: ${duration(Math.ceil(event.leftMs / 1000))} left. Nothing of yours is running.`);
		case "context":
			return at(now, nudgeText(event.tokens));
	}
};

const twoDigits = (n: number): string => String(n).padStart(2, "0");

/** A message with the time it happened in front, in UTC and in time played into the run: `[17:36:08, 1:48:30 into the run] You died. ...`. */
const timed = (at: string, playedMs: number, text: string): string => {
	const played = Math.floor(playedMs / 1000);

	return `[${at.slice(11, 19)}, ${Math.floor(played / 3600)}:${twoDigits(Math.floor((played % 3600) / 60))}:${twoDigits(played % 60)} into the run] ${text}`;
};

/** The bounds of the post-run turn: how long it may take, and how many output tokens its replies may use in all. */
export type PostRunLimits = { ms: number; outputTokens: number };

export const POST_RUN_LIMITS: PostRunLimits = { ms: 120_000, outputTokens: 20_000 };

/** The first event of a run, which starts its first turn. */
export const RUN_STARTED = "The run has started. The objective is in the system prompt.";

/** The first event of a continued run, in place of `RUN_STARTED`: the run stopped, `why`, and goes on in a new conversation that starts from `transcript`. */
export const runContinued = (why: string, transcript: string): string =>
	`The run continues after it stopped (${why}). It is the same run: the objective is in the system prompt, and the time played before the stop counts. The player and the world are as they were at the stop. /work is as it was, but nothing of yours runs: every process was ended, bash ids start again from 1, and the earlier bash logs are gone. Your conversation before the stop, as far as it is kept, follows.\n\n<earlier-conversation>\n${transcript}\n</earlier-conversation>`;

/** The one event of the post-run turn. */
export const RUN_OVER =
	"The run is over, and game input is closed. If the SDK, the tools or the docs got in your way, or you have any other issues or complaints, file each with `papercut`, one report per problem. Then end your turn.";

/** How the post-run turn ended: the conversation ended its turn, a limit of `PostRunLimits` passed, or the run was stopped. */
type PostRunEnd = "turn-ended" | "time" | "tokens" | "stopped";

/** One id per event, so an event submitted twice goes into the conversation once. */
const requestIdOf = (event: MainLoopEvent): string =>
	event.kind === "chat" || event.kind === "note"
		? `${event.kind}-${event.event.seq}`
		: event.kind === "bash-ended"
			? `bash-${event.record.id}`
			: event.kind === "env-restarted"
				? `env-restarted-${event.restart}`
				: event.kind === "death"
					? `death-${event.death.seq}`
					: event.kind === "nudge"
						? `nudge-${event.nudge}`
						: event.kind === "context"
							? `context-${event.nudge}`
							: event.kind;

const clip = (text: string): string => (text.length <= MAX_RESULT_CHARS ? text : `${text.slice(0, MAX_RESULT_CHARS)}\n[${text.length - MAX_RESULT_CHARS} more characters cut]`);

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

/** Seconds as the prompt says them, in hours, minutes and seconds: "8 hours", "1 hour 30 minutes", "45 seconds". */
const duration = (seconds: number): string => {
	const parts: [number, string][] = [
		[Math.floor(seconds / 3600), "hour"],
		[Math.floor((seconds % 3600) / 60), "minute"],
		[seconds % 60, "second"],
	];

	return parts.flatMap(([count, unit]) => (count === 0 ? [] : [`${count} ${unit}${count === 1 ? "" : "s"}`])).join(" ");
};

/**
 * The system prompt: what the agent can do, and nothing on how to do it well (ADR-0042). It lists the tools and the commands and says where the
 * documentation is; the tools describe themselves. It states the run: its objective, in a section of its own, its time limit of `seconds` of play, that no one answers during it or reads the
 * replies, and its end, at the time cap or when the objective is met. Its one line of advice is to start experimenting right away (Aditya, 2026-10-28). It names the sandbox, the SDK, the
 * workspace, the model aliases and the labels of the messages.
 */
export const systemPrompt = (options: {
	player: string | null;
	aliases: Readonly<Record<string, { kind: "llm" | "decision" }>>;
	objective: string;
	seconds: number;
	reads: readonly HelperRead[];
}): string => {
	const aliases = Object.entries(options.aliases);

	const named = (kind: "llm" | "decision") =>
		aliases
			.filter(([, alias]) => alias.kind === kind)
			.map(([name]) => name)
			.join(", ") || "none";

	return [
		`You are a player in Minecraft${options.player === null ? "" : `, named ${options.player}`}. You act in the game by writing and running TypeScript.`,
		`This is a run with one objective, below. The run has a time limit of ${duration(options.seconds)} of play. No one answers questions or gives directions during the run. No one reads your replies during the run; only your tool calls act. The run ends at the time cap or when the objective is met. Start experimenting right away.`,
		`Objective: ${options.objective}`,
		"Your tools are read, write, edit and bash, which act in a sandbox with no network. read shows a PNG, JPEG, GIF or WebP file as an image. The tool calls of one message run at the same time, except in a message with a bash call, whose calls run one after another in their order.",
		"The workspace is /work. What you write there stays for the whole run. A program is a .ts file there, run with `bun run` from bash. Two folders in it are your own: /work/docs, which starts with the SDK's README.md, and /work/code, for your programs, where `tsrs --noEmit` checks types; a run that did not start from earlier work starts it with example programs, which /work/docs/README.md names at its top, and package.json and tsconfig.json.",
		'Code imports one package as one object: `import { mcsdk } from "mcsdk"`. Its source, with its doc comments, is at /node_modules/mcsdk.',
		"One command is on the sandbox's PATH beside the shell's: `papercut SUMMARY --expected TEXT --happened TEXT [--reproduce TEXT]` files a papercut report for the user about something in the SDK or the harness that got in your way. You cannot read reports back.",
		helperReadsFact(options.reads),
		`Model aliases for mcsdk.ai.generate: ${named("llm")}. For mcsdk.ai.decide: ${named("decision")}.`,
		`Messages arrive while you work. Each starts with when it happened, in UTC and in time played into the run, and says what it is: "${RUN_STARTED}" once at the start, \`Chat from NAME:\` chat from another player, \`Server message:\` a line from the server, \`Note from PROGRAM:\` a note a program sent with \`mcsdk.core.notify\`, \`bash N ended:\` the end of a bash command that answered running, \`The run is still going:\` when your turn has ended and nothing of yours runs, and messages for a restart of the sandbox environment, each death, and the end of the run.`,
		`A bash result is cut at ${MAX_RESULT_CHARS} characters.`,
		"/work/docs/HARNESS.md says how turns, bash commands and these messages work.",
	].join("\n\n");
};

/** What a tool call answers: the text the model gets, whether it went well, and the attributes of its trace span. */
type ToolDone = { text: string; ok: boolean; attrs?: Record<string, Json> };

/** A sandbox environment that says whether it has ended: its container crashed or was cleaned up. */
export type SandboxEnv = ExecutionEnv & { readonly closed: boolean };

export type MainLoopOptions = {
	runtime: Runtime;
	storage: Storage;
	models: Models;
	model: ModelRef;
	alias: string;
	effort?: "low" | "medium" | "high";
	instructions: string;
	/** The tools disabled in the main conversation. */
	disabled: readonly ToolName[];
	/** Starts the main conversation's sandbox environment, where `bash`, `read`, `write` and `edit` act: at open, and again at the next use after one ended. `stop` cleans up the newest. */
	startEnv: () => Promise<SandboxEnv>;
	/** Starts a separate container on the restricted fork socket. */
	startForkEnv?: () => Promise<SandboxEnv>;
	/** How long `bash` waits before it answers `running`; `BASH_WAIT_MS` unless given. */
	bashWaitMs?: number;
	/** Where the main conversation's turns and the bash commands are marked running, for the run's idle time, which is only measured. */
	activity?: Activity;
	/** How much of the run's time had been played `agoMs` ago, which each event says beside the time it happened. */
	playedMs: (agoMs: number) => number;
	/** How much of the run's time is left, which a nudge says; none is sent with none left. */
	leftMs: () => number;
	/**
	 * The run spec's compaction thresholds, over `compactionFor`'s for the model. With `prompt: "shelley"` the main conversation gets the `compact` tool
	 * and, past the background start, a message asking it to compact; pi-durable then compacts only at the blocking threshold, with the game summary where `gameSummary` is given.
	 */
	compaction?: CompactionSettings;
	/** The run's objective for the main conversation's compaction summaries from the game prompt (`gameSummary`); without it they are pi-durable's stock summaries (a run spec's `stock`). */
	gameSummary?: { objective: string } | undefined;
	/** Whether each bash result, bash end, death and nudge ends with the state the newest frame shows (`Runtime.state`), as `State: ...`. */
	stateDump?: boolean;
};

export type MainLoop = {
	/** Puts an event into the main conversation. It steers a run in progress, or starts one. */
	deliver(event: MainLoopEvent): Promise<void>;
	/** When the main conversation's last reply before the post-run turn came; null before the first. */
	lastTurnAt(): Date | null;
	/** How many nudges were sent at the run's stops. */
	nudges(): number;
	/** How long the run was stopped, in all: its turn ended and nothing of the agent's running (`openStops`). */
	stoppedMs(): number;
	/**
	 * The post-run turn, at a natural end of the run: stops the intake of chat, deaths and forks, closes game input, ends the forks and the turn in progress, and sends the conversation the end of the run as an event.
	 * It ends when the conversation ends its turn, at `limits`, or when `signal` aborts, and is one `phase` span `post-run` of the trace, which its turns hang under.
	 */
	postRun(limits: PostRunLimits, signal: AbortSignal): Promise<void>;
	/** Stops the event intake and the conversation, killing a bash command it waits on, and writes the conversation's text export into the records: every step, whatever became of the others. Answers the steps that failed; a second call answers the same. */
	stop(): Promise<StepFailure[]>;
};

/** One line of the text export per message, in order. */
const exportLines = (message: Message): string[] => {
	if (message.role === "user") return [`[user] ${!Array.isArray(message.content) ? message.content : message.content.map((b) => (b.type === "text" ? b.text : `[${b.type}]`)).join(" ")}`];

	if (message.role === "toolResult") return [`[result ${message.toolName}${message.isError ? ", error" : ""}] ${message.content.map((b) => (b.type === "text" ? b.text : `[${b.type}]`)).join(" ")}`];

	if (message.role !== "assistant") return [];

	return message.content.map((block) =>
		block.type === "text" ? `[assistant] ${block.text}` : block.type === "thinking" ? `[thinking] ${block.thinking}` : `[call ${block.name}] ${JSON.stringify(block.arguments)}`,
	);
};

/** The main loop failed part way through opening: why, and the cleanup steps of what had opened that failed in turn. */
export class MainLoopNotOpened extends TaggedError("MainLoopNotOpened")<{ message: string; cause: unknown; failures: StepFailure[] }> {}

/**
 * The programming agent's main loop (ADR-0042): one durable pi-durable conversation whose tools act in its sandbox environment.
 * The start of the run, chat from the game, the ends of bash commands and deaths are put into it as events. A before-tool hook applies the conversation's tool policy.
 * Every reply is a `turn` line of the trace and every tool call a `tool-call` line under it; a bash command hangs under the call that started it.
 */
export const openMainLoop = async (options: MainLoopOptions): Promise<MainLoop> => {
	const opened: Step[] = [];

	try {
		return await openSteps(options, opened);
	} catch (error) {
		throw new MainLoopNotOpened({ message: error instanceof Error ? error.message : String(error), cause: error, failures: await runSteps(opened.toReversed()) });
	}
};

/** Opens the main loop, adding the cleanup of each part to `opened` as it opens, so a failure part way closes what had opened. */
const openSteps = async (options: MainLoopOptions, opened: Step[]): Promise<MainLoop> => {
	const { runtime } = options;
	let turn: string | null = null;
	const forkTurns = new Map<ConversationId, string>();
	const forkEnvs = new Map<ConversationId, SandboxEnv>();
	const bashConversations = new Map<string, ConversationId>();
	const forkTasks = new Map<ConversationId, ForkTask>();
	const activeForks = new Set<Promise<void>>();
	const forkConversations = new Set<Awaited<ReturnType<Harness["root"]>>>();
	const finishedForks = new Set<ConversationId>();
	const refusedAnswers = new Map<ConversationId, number>();
	let postRun: { span: string; limits: PostRunLimits; outputTokens: number; spent: PromiseWithResolvers<PostRunEnd> } | null = null;
	let lastTurnAt: Date | null = null;

	/** Traces a tool call that started at `start` and ends now, under its conversation's current turn. */
	const traceToolCall = (call: { span: string; name: string; conversation: ConversationId; start: string; ok: boolean; attrs: Record<string, Json> }) =>
		runtime.trace({
			execution: null,
			span: call.span,
			parent: forkTurns.get(call.conversation) ?? turn,
			kind: "tool-call",
			name: call.name,
			start: call.start,
			end: new Date().toISOString(),
			status: call.ok ? "ok" : "error",
			attrs: call.attrs,
		});

	/** Runs one tool call as a span under the current turn, and traces it with its status. A call that throws is an error result. */
	const traced = async (tool: ToolName | "compact", run: (span: string) => Promise<ToolDone>, conversation: ConversationId): Promise<ToolExecutionResult> => {
		const span = spanId();
		const start = new Date().toISOString();
		const done = (await Result.tryPromise(() => run(span))).match({ ok: (value): ToolDone => value, err: ({ message }): ToolDone => ({ text: message, ok: false, attrs: { error: message } }) });

		await traceToolCall({ span, name: tool, conversation, start, ok: done.ok, attrs: done.attrs ?? {} });

		return { output: [{ type: "text", text: clip(done.text) }], isError: !done.ok };
	};

	/** A tool of ours, traced. It runs sequentially: a message with a call of it runs all its calls in order, as a command may use what a write or edit before it in the message wrote. */
	const tool = <P extends TSchema>(name: ToolName, description: string, parameters: P, run: (args: Static<P>, span: string, context: Context, api: ToolExecutionApi) => Promise<ToolDone>) =>
		defineTool({ name, description, parameters, executionMode: "sequential", execute: (args: Static<P>, api, context) => traced(name, (span) => run(args, span, context, api), api.conversationId) });

	/** One of pi's file tools as pi-durable ships it, its description saying where paths lead, and each call traced as a tool-call span with the path it named. */
	const fileTool = <P extends TObject<{ path: TString }>, D extends JsonValue>(registration: ToolRegistration<P, D>): ToolRegistration<P, D> => ({
		...registration,
		description: `${registration.description} It acts in the sandbox container as its user: a relative path resolves against /work, and an absolute one names any file the container lets it reach, /node_modules/mcsdk and /tmp included.`,
		execute: async (args, api, context) => {
			const start = new Date().toISOString();
			let ok = false;

			try {
				const result = await registration.execute(args, api, context);

				ok = result.isError !== true;

				return result;
			} finally {
				await traceToolCall({ span: spanId(), name: registration.name, conversation: api.conversationId, start, ok, attrs: { path: args.path } });
			}
		},
	});

	let open = true;
	const closing = new AbortController();
	let submitting = 0;
	let queued = 0;
	let inbox = Promise.resolve();

	/**
	 * Puts an event into the conversation unless the loop is stopping; answers whether it did. Events go in one at a time, in the order they came,
	 * each stamped with its time as it comes; during a pause they wait for the resume.
	 */
	const submit = (event: MainLoopEvent): Promise<boolean> => {
		if (!open) return Promise.resolve(false);
		const content = eventText(event, options.playedMs);

		submitting += 1;

		const submitted = inbox
			.then(async () => {
				await runtime.pause.resumed(closing.signal);

				if (!open) return false;
				const stated = event.kind === "bash-ended" || event.kind === "death" || event.kind === "nudge" ? await withState(content) : content;

				await root.submit({ type: "input", content: stated, whenBusy: "steer", requestId: requestIdOf(event) }, context);

				return true;
			})
			.finally(() => {
				submitting -= 1;
			});

		inbox = submitted.then(
			() => undefined,
			() => undefined,
		);

		return submitted;
	};

	/** No conversation, the main one or a fork, starts a model call or a tool call while the run is paused, except in the post-run turn. */
	const unpaused = async (signal: AbortSignal | undefined): Promise<void> => {
		if (postRun !== null) return;
		await runtime.pause.resumed(signal);
		signal?.throwIfAborted();
	};

	const deliver = async (event: MainLoopEvent): Promise<void> => void (await submit(event));

	/** `text` and, with the state dump on, the state the newest frame shows, when the client answers. */
	const withState = async (text: string): Promise<string> => {
		const dump = options.stateDump === true ? await runtime.state() : null;

		return dump === null ? text : `${text}\n\nState: ${dump.text}`;
	};

	let env = await options.startEnv();

	opened.push({ name: "environment", run: () => env.cleanup(context) });
	let restarts = 0;
	let restarting: Promise<SandboxEnv> | null = null;

	/** The live environment; one that ended is replaced by a fresh one, once however many calls ask, and the conversation is told. */
	const currentEnv = (): SandboxEnv | Promise<SandboxEnv> => {
		if (!env.closed) return env;

		restarting ??= options
			.startEnv()
			.then((fresh) => {
				env = fresh;
				void deliver({ kind: "env-restarted", restart: ++restarts });

				return fresh;
			})
			.finally(() => {
				restarting = null;
			});

		return restarting;
	};

	/** A nudge goes in at a stop unless a message is already on its way to start the next turn, or no time is left. */
	const stops = openStops((nudge) => {
		const leftMs = options.leftMs();

		if (submitting > 0 || queued > 0 || leftMs <= 0) return false;
		void deliver({ kind: "nudge", nudge, leftMs });

		return true;
	}, options.activity);

	opened.push({ name: "stops", run: stops.stop });
	stops.paused(runtime.pause.paused());
	const unlistenPause = runtime.pause.listen(stops.paused);

	opened.push({ name: "pause watch", run: unlistenPause });
	runtime.executions.listen(stops.executions);
	opened.push({ name: "execution watch", run: () => runtime.executions.listen(null) });

	const bash = openBashCommands({
		records: runtime.layout.bash,
		waitMs: options.bashWaitMs ?? BASH_WAIT_MS,
		trace: runtime.trace,
		pause: runtime.pause,
		activity: stops,
		lastInFlight: runtime.bashCalls.end,
		started: (record) => {
			runtime.bashCalls.start(record.span);
			const conversation = bashConversations.get(record.parent);
			const task = conversation === undefined ? undefined : forkTasks.get(conversation);

			if (task !== undefined) runtime.recordForkParent(record.span, task.fork);
		},
		ended: async (record) => {
			const conversation = bashConversations.get(record.parent);

			bashConversations.delete(record.parent);

			if (conversation === root.id) return submit({ kind: "bash-ended", record });
			const fork = [...forkConversations].find((entry) => entry.id === conversation);

			if (!open || fork === undefined || finishedForks.has(fork.id)) return false;
			await fork.submit({ type: "input", content: eventText({ kind: "bash-ended", record }, options.playedMs), whenBusy: "steer", requestId: `bash-${record.id}` }, context);

			return true;
		},
	});

	const waitS = (options.bashWaitMs ?? BASH_WAIT_MS) / 1000;
	const mainModel = options.models.getModel(options.model.provider, options.model.modelId);

	if (mainModel === undefined) throw new Error(`the main loop's model ${options.model.provider}/${options.model.modelId} is not among the models`);
	const compaction = compactionFor(mainModel.contextWindow, options.compaction);
	const shelley = options.compaction?.prompt === "shelley";

	const tools = [
		fileTool(createReadTool()),
		fileTool(createWriteTool()),
		fileTool(createEditTool()),
		tool(
			"bash",
			`Runs a bash command in /work in the sandbox and waits up to ${waitS} s. A command that ends by then answers with its exit code and the tail of its output. One still running answers \`running, id N\`, and its end (exit code and output tail) arrives later as a message. \`async: true\` answers \`running, id N\` at once. A command's whole output goes to /work/.bash/N.log, which you can read while it runs. A command owns every process it starts: whatever it leaves running when it ends is killed, so start long-running work as its own command with \`async: true\`, not with \`&\`. Stop a command with kill or pkill. \`timeout\` (seconds) ends the command after that long.`,
			Type.Object({
				command: Type.String({ minLength: 1, description: "Bash command to execute" }),
				timeout: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Timeout in seconds (optional, no default timeout)" })),
				async: Type.Optional(Type.Boolean({ description: "default false" })),
			}),
			async (args, span, { abortSignal }, api) => {
				if (api.env === undefined) return { text: "No execution environment in this conversation", ok: false };
				bashConversations.set(span, api.conversationId);
				const answer = await bash.run(args, span, api.env, abortSignal);
				const { record } = answer;

				if (answer.kind === "ended") bashConversations.delete(span);

				if (answer.kind === "running")
					return { text: await withState(`running, id ${record.id}. Output so far is in ${record.log}; its end arrives as a message.`), ok: true, attrs: { bash: record.id, running: true } };
				const { status } = answer.record.end;

				return { text: await withState(endedText(answer.record)), ok: status.kind === "exited" && status.code === 0, attrs: { bash: record.id, running: false } };
			},
		),
	];

	const answerTool = defineTool({
		name: "fork_answer",
		callers: ["model"],
		description: "Ends this fork with its final answer to the calling program: text, or JSON that fits the schema the task gives.",
		parameters: Type.Object({ answer: Type.Unsafe<JsonValue>({ description: "The answer: text, or JSON that fits the task's schema" }) }),
		execute: async ({ answer }, api) => {
			const task = forkTasks.get(api.conversationId);

			if (task === undefined) return { output: [{ type: "text", text: "ToolDisabled: this is not a fork" }], isError: true };
			const problem = answerProblem(answer, task.schema);

			if (problem !== null) {
				const refused = (refusedAnswers.get(api.conversationId) ?? 0) + 1;

				refusedAnswers.set(api.conversationId, refused);

				if (refused < MAX_FORK_ANSWER_ATTEMPTS) return { output: [{ type: "text", text: `the answer was not taken: ${problem}` }], isError: true };
				finishedForks.add(api.conversationId);
				await runtime.forkAnswer(task.fork, { ok: false, error: `the fork gave ${refused} answers that were not taken; the last: ${problem}` });

				return { output: [{ type: "text", text: `the answer was not taken, and this fork has ended: ${problem}` }], isError: true, control: { terminate: true } };
			}

			finishedForks.add(api.conversationId);
			const at = new Date().toISOString();
			await runtime.trace({
				execution: null,
				span: spanId(),
				parent: forkTurns.get(api.conversationId) ?? task.parent,
				kind: "tool-call",
				name: "fork_answer",
				start: at,
				end: at,
				status: "ok",
				attrs: { fork: task.fork },
			});
			await runtime.forkAnswer(task.fork, { ok: true, value: answer });

			return { output: [{ type: "text", text: "answered" }], control: { terminate: true } };
		},
	});

	const compactTool = defineTool({
		name: "compact",
		description: compactDescription(compaction.keepRecentTokens),
		parameters: CompactArgs,
		execute: (args, api, hookContext) =>
			traced(
				"compact",
				() => compact(args, { conversation: root, keepRecentTokens: compaction.keepRecentTokens, sent: windowImages, compacted: () => nudges?.compacted() }, api.callId, hookContext),
				api.conversationId,
			),
	});

	const mainTools = shelley ? [...tools, compactTool] : tools;
	let carriedAt = 0;
	let carrying: Promise<void> | null = null;

	/** Writes the transcript a continued run starts from (`carriedTranscript`) into the records, from the context as it was committed; a write asked for while one runs is that one. */
	const saveCarry = (): Promise<void> =>
		(carrying ??= root
			.context(context)
			.then((view) => writeFileSync(runtime.layout.carry, `${carriedTranscript(view)}\n`, { mode: 0o600 }))
			.finally(() => {
				carrying = null;
			}));

	const nudges = shelley ? openNudges(mainModel.contextWindow - compaction.reserveTokens - compaction.backgroundTokens) : null;
	let contextNudges = 0;

	const registry = createRegistry();

	registry.install(
		defineExtension({
			name: "programming-agent",
			tools: [...mainTools, answerTool],
			hooks: [
				hook(ToolTask, {
					beforeTool: async (call, api, { abortSignal }) => {
						await unpaused(abortSignal);
						const policy = await api.snapshot(ToolPolicy, api.conversationId, context);

						const fork = forkTasks.get(api.conversationId);
						const endedFork = api.conversationId !== root.id && (fork === undefined || finishedForks.has(api.conversationId));
						const notSelected = fork !== undefined && call.name !== "fork_answer" && !(fork.tools ?? []).some((name) => name === call.name);

						if (!endedFork && !notSelected && !(policy?.disabled ?? []).some((name) => name === call.name)) return undefined;
						const at = new Date().toISOString();

						await runtime.trace({
							execution: null,
							span: spanId(),
							parent: forkTurns.get(api.conversationId) ?? turn,
							kind: "tool-call",
							name: call.name,
							start: at,
							end: at,
							status: "refused",
							attrs: { error: "ToolDisabled", reason: endedFork ? "fork-ended-or-missing" : "tool-policy", conversation: api.conversationId },
						});

						return { block: `ToolDisabled: ${call.name} is disabled in this conversation` };
					},
				}),
				hook(GenerationTask, {
					beforeRequest: async (request, api, { abortSignal }) => {
						await unpaused(abortSignal);

						return { messages: windowImages(request.messages) };
					},
					afterResponse: async (message: AssistantMessage, api) => {
						const end = new Date();

						const span = spanId();
						const fork = forkTasks.get(api.conversationId);

						if (api.conversationId === root.id) turn = span;
						else forkTurns.set(api.conversationId, span);

						if (api.conversationId === root.id && end.getTime() - carriedAt >= CARRY_EVERY_MS) {
							carriedAt = end.getTime();
							void saveCarry().catch((error: Error) => console.error(`main loop: carry export: ${error.message}`));
						}

						if (api.conversationId === root.id && postRun === null) lastTurnAt = end;

						if (api.conversationId === root.id && message.content.some((block) => block.type === "toolCall")) stops.toolCalled();
						await runtime.trace({
							execution: null,
							span,
							parent: fork?.parent ?? (api.conversationId === root.id ? (postRun?.span ?? null) : null),
							kind: "turn",
							name: api.conversationId === root.id ? "main" : "fork",
							start: new Date(end.getTime() - (message.durationMs ?? 0)).toISOString(),
							end: end.toISOString(),
							status: message.stopReason === "error" || message.stopReason === "aborted" ? "error" : "ok",
							attrs: {
								alias: options.alias,
								model: message.model,
								stopReason: message.stopReason,
								latencyMs: message.durationMs ?? null,
								tokens: { input: message.usage.input, output: message.usage.output, cacheRead: message.usage.cacheRead, cacheWrite: message.usage.cacheWrite },
								cost: message.usage.cost.total,
								error: message.errorMessage ?? null,
								toolCalls: message.content.flatMap((block) => (block.type === "toolCall" ? [block.name] : [])),
							},
						});

						const tokens = calculateContextTokens(message.usage);

						if (api.conversationId === root.id && postRun === null && tokens > 0 && nudges?.due(tokens) === true) void deliver({ kind: "context", tokens, nudge: ++contextNudges });

						if (api.conversationId !== root.id || postRun === null) return;
						postRun.outputTokens += message.usage.output;

						if (postRun.outputTokens >= postRun.limits.outputTokens) postRun.spent.resolve("tokens");
					},
				}),
			],
		}),
	);

	const game = options.gameSummary;

	if (game !== undefined) {
		const run = { objective: game.objective, timeLeft: () => duration(Math.max(0, Math.ceil(options.leftMs() / 1000))) || "none" };
		const maxTokens = Math.min(Math.floor(0.8 * compaction.reserveTokens), mainModel.maxTokens);

		registry.install(
			defineExtension({
				name: "game-summary",
				hooks: [
					hook(CompactionTask, {
						beforeCompact: (summarized, api, hookContext) =>
							api.conversationId === root.id
								? gameSummary(summarized.messages, run, { models: api.models, model: options.model, effort: options.effort ?? "medium", maxTokens }, hookContext)
								: undefined,
					}),
				],
			}),
		);
	}

	const harness = await Harness.open(
		options.storage,
		{
			models: reportingSummaries(options.models, ({ message, start, end }) => {
				nudges?.compacted();

				return runtime.trace({
					execution: null,
					span: spanId(),
					parent: turn,
					kind: "compaction",
					name: "summary",
					start: start.toISOString(),
					end: end.toISOString(),
					status: message.stopReason === "error" || message.stopReason === "aborted" ? "error" : "ok",
					attrs: {
						alias: options.alias,
						model: message.model,
						stopReason: message.stopReason,
						latencyMs: end.getTime() - start.getTime(),
						tokens: { input: message.usage.input, output: message.usage.output, cacheRead: message.usage.cacheRead, cacheWrite: message.usage.cacheWrite },
						cost: message.usage.cost.total,
						error: message.errorMessage ?? null,
					},
				});
			}),
			registry,
			settings: { compaction: shelley ? { ...compaction, backgroundTokens: 0 } : compaction, steeringMode: "all", followUpMode: "all" },
			env: ({ conversationId }): SandboxEnv | Promise<SandboxEnv> | undefined => (conversationId === root.id ? currentEnv() : forkEnvs.get(conversationId)),
		},
		context,
	);

	opened.push({ name: "harness", run: () => harness.close(context) });
	const root = await harness.root(context, { agent: { model: options.model, thinkingLevel: options.effort ?? "medium", instructions: options.instructions, tools: mainTools } });

	await root.commit(async (tx) => {
		(await tx.doc(ToolPolicy, root.id)).disabled = [...options.disabled];
	}, context);

	const view = await root.viewState(context);
	let releaseTurn: (() => void) | null = null;

	/** A turn runs while the conversation is busy, which is while pi-durable's live document holds a run. */
	const unwatch = view.subscribe((value) => {
		const busy = value.docs["pi.live"]?.run !== undefined;

		const inbox = value.docs["pi.inbox"]?.items;

		queued = Array.isArray(inbox) ? inbox.length : 0;

		if (busy && releaseTurn === null) releaseTurn = stops.begin();
		else if (!busy && releaseTurn !== null) {
			releaseTurn();
			releaseTurn = null;
		}
	});

	const stopWatch = () => {
		unwatch();
		view.dispose();
	};

	opened.push({ name: "turn watch", run: stopWatch });

	const runFork = async (task: ForkTask): Promise<void> => {
		const snapshot = await root.context(context);
		const at = snapshot.entries.at(-1)?.id;

		if (at === undefined) {
			await runtime.forkAnswer(task.fork, { ok: false, error: "the main conversation has no committed snapshot" });

			return;
		}

		const fork = await root.fork(at, { ownership: { kind: "ownerless" }, agent: { tools: [...tools, answerTool] } }, context);

		if (options.startForkEnv === undefined) throw new Error("fork environment is not configured");
		const forkEnv = await options.startForkEnv();

		forkTasks.set(fork.id, task);
		forkEnvs.set(fork.id, forkEnv);
		forkConversations.add(fork);

		const cancel = () => {
			finishedForks.add(fork.id);
			void fork.abort(context);
		};

		task.signal.addEventListener("abort", cancel, { once: true });

		try {
			if (!open || task.signal.aborted) return;
			await fork.submit(
				{
					type: "input",
					content: `${task.task}\nReturn your final answer with fork_answer${task.schema === undefined ? ", as text." : `, as JSON that fits this JSON Schema: ${JSON.stringify(task.schema)}`}`,
					requestId: task.fork,
				},
				context,
			);
			await fork.waitForIdle(context);
			await runtime.forkAnswer(task.fork, { ok: false, error: "the fork ended without fork_answer" });
		} finally {
			finishedForks.add(fork.id);
			forkConversations.delete(fork);
			await fork.abort(context);
			await forkEnv.cleanup(context);
			forkEnvs.delete(fork.id);
			task.signal.removeEventListener("abort", cancel);
			forkTasks.delete(fork.id);
			forkTurns.delete(fork.id);
			refusedAnswers.delete(fork.id);
		}
	};

	runtime.forks.listen((task) => {
		const work = runFork(task)
			.catch(async () => runtime.forkAnswer(task.fork, { ok: false, error: "the fork failed" }))
			.finally(() => activeForks.delete(work));

		activeForks.add(work);
	});
	opened.push({ name: "fork intake", run: () => runtime.forks.listen(null) });
	let reading = true;
	const head = await runtime.events.read(null, 0);

	/** Chat from others and the programs' notes reach the conversation as they arrive; the player's own chat does not. */
	const readChat = async (): Promise<void> => {
		let cursor = head.cursor;

		while (reading) {
			const batch = await runtime.events.read(cursor, 1000);

			cursor = batch.cursor;

			for (const event of batch.events) {
				if (!reading) break;

				if (event.kind === "chat" && !event.own) void deliver({ kind: "chat", event });

				if (event.kind === "note") void deliver({ kind: "note", event });
			}
		}
	};

	const intake = readChat();

	runtime.deaths.listen((death) => void deliver({ kind: "death", death }));

	return {
		deliver,
		lastTurnAt: () => lastTurnAt,
		nudges: stops.sent,
		stoppedMs: stops.stoppedMs,
		postRun: async (limits, signal) => {
			stops.stop();
			runtime.executions.listen(null);
			reading = false;
			runtime.deaths.listen(null);
			runtime.forks.listen(null);
			await runtime.closeGame();
			await Promise.all([...forkConversations].map((fork) => fork.abort(context)));
			await root.abort(context);
			const start = new Date().toISOString();
			const phase = { span: spanId(), limits, outputTokens: 0, spent: Promise.withResolvers<PostRunEnd>() };
			const stopped = Promise.withResolvers<PostRunEnd>();
			const timer = setTimeout(() => phase.spent.resolve("time"), limits.ms);
			const stop = () => stopped.resolve("stopped");

			postRun = phase;
			signal.addEventListener("abort", stop, { once: true });

			if (signal.aborted) stop();

			try {
				await root.submit({ type: "input", content: timed(new Date().toISOString(), options.playedMs(0), RUN_OVER), requestId: "run-over" }, context);
				const ended = await Promise.race([root.waitForIdle(context).then((): PostRunEnd => "turn-ended"), phase.spent.promise, stopped.promise]);

				if (ended !== "turn-ended") await root.abort(context);
				await runtime.trace({
					execution: null,
					span: phase.span,
					parent: null,
					kind: "phase",
					name: "post-run",
					start,
					end: new Date().toISOString(),
					status: "ok",
					attrs: { ended, outputTokens: phase.outputTokens, limits },
				});
			} finally {
				clearTimeout(timer);
				signal.removeEventListener("abort", stop);
			}
		},
		stop: once(() => {
			open = false;
			closing.abort();
			unlistenPause();
			stops.stop();
			runtime.executions.listen(null);
			reading = false;
			runtime.forks.listen(null);
			runtime.deaths.listen(null);

			return runSteps([
				{ name: "chat intake", run: () => intake },
				{ name: "conversation", run: () => root.abort(context) },
				{ name: "turn watch", run: stopWatch },
				{ name: "bash commands", run: () => bash.stop() },
				{ name: "environment", run: () => env.cleanup(context) },
				{
					name: "forks",
					run: async () => {
						await Promise.all([...forkConversations].map((fork) => fork.abort(context)));
						await Promise.all(activeForks);
					},
				},
				{
					name: "conversation export",
					run: async () => {
						const view = await root.context(context);

						writeFileSync(runtime.layout.conversation, `${view.entries.flatMap((entry) => (entry.model ?? []).flatMap(exportLines)).join("\n")}\n`, { mode: 0o600 });
					},
				},
				{ name: "carry export", run: () => (carrying ?? Promise.resolve()).then(saveCarry) },
				{ name: "harness", run: () => harness.close(context) },
			]);
		}),
	};
};
