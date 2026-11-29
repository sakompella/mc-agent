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
	type Conversation,
	type ModelRef,
	type Storage,
	type Submission,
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
import type { GameEvent, HurtCause, StateDump } from "../../mcsdk/src/public.ts";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { ACT_DESCRIPTION, ACT_TIMEOUT_MS, ActArgs, openActs } from "./act.ts";
import { BASH_WAIT_MS, type EndedBash, endedQuietlyWithOne, endedText, openBashCommands } from "./bash.ts";
import { openDeathLines } from "./death-lines.ts";
import { WIKI_POINTER } from "./knowledge.ts";
import type { ForkTask } from "./fork.ts";
import type { Team } from "./team.ts";
import type { JsonSchema } from "./models/structured-output.ts";
import type { Activity } from "./idle.ts";
import { openFacts, type Milestone } from "./run-facts.ts";
import { type NudgePacing, openStops } from "./stops.ts";
import { type NoteDelivery, notesText, openNotes } from "./notes.ts";
import type { HeartbeatFired } from "./heartbeats.ts";
import { delayText } from "../../mcsdk/src/heartbeat.ts";
import { carriedTranscript } from "./carry.ts";
import { takeProviderTiming } from "./provider-timing.ts";
import { openCallGate } from "./call-gate.ts";
import { compactionFor, gameSummary, objectiveText, pinObjective, reportingSummaries } from "./compaction.ts";
import { compact, CompactArgs, compactDescription, nudgeText, openNudges } from "./compact-tool.ts";
import { calculateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { CompactionSettings } from "../../liveeval/src/run-spec.ts";
import { FRAMES_OFF_MESSAGE } from "./frames.ts";
import { type FrameFormat, imageProcessorFor } from "./frame-format.ts";
import { imageWindowFor, windowImagesIn } from "./image-window.ts";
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
 * What reaches the main conversation as an event: the start of the run or its continuation after a stop (`why` it stopped, and the earlier conversation as `carriedTranscript` gave it), a chat message from the game, the notes of programs that waited together (`event` the newest), a heartbeat that fired, the end of a bash command that answered `running`, a restart of the sandbox environment, a death,
 * nudge number `nudge` at a stop of the run (`openStops`), with `leftMs` of the run's time left, or, in a run whose compaction is `shelley`, compaction nudge number `nudge` at `tokens` of context.
 */
export type MainLoopEvent =
	| { kind: "run-started"; objective: string; seconds: number }
	| { kind: "run-continued"; objective: string; leftSeconds: number; why: string; transcript: string }
	| { kind: "nudge"; nudge: number; leftMs: number }
	| { kind: "chat"; event: Extract<GameEvent, { kind: "chat" }> }
	| { kind: "server"; event: Extract<GameEvent, { kind: "server" }> }
	| { kind: "note"; event: Extract<GameEvent, { kind: "note" }>; delivery: NoteDelivery }
	| { kind: "heartbeat"; beat: HeartbeatFired }
	| { kind: "whisper"; event: Extract<GameEvent, { kind: "whisper" }> }
	| { kind: "hurt"; event: Extract<GameEvent, { kind: "hurt" }> }
	| { kind: "disconnected"; event: Extract<GameEvent, { kind: "disconnected" }> }
	| { kind: "reconnected"; event: Extract<GameEvent, { kind: "reconnected" }> }
	| { kind: "bash-ended"; record: EndedBash; left: readonly number[] }
	| { kind: "env-restarted"; restart: number }
	| { kind: "death"; death: Death; line: string }
	| { kind: "context"; tokens: number; nudge: number }
	| { kind: "task-ended"; task: string; description: string; turn: number; end: TaskEnd };

/** Hits of one cause with no attacker in view are told at most this often. */
const SAME_HURT_MS = 3000;

/** How long after a read of the player's state a hit brings another: the last read before a death shows what the player held. */
const HURT_READ_MS = 1000;

/** What the player was shown of a hit, in words: what hit, and a hit by what was in view with how far and on which side. */
const HURT_WORDS: Readonly<Record<HurtCause, string>> = {
	melee: "melee, not in view",
	projectile: "projectile, not in view",
	explosion: "explosion",
	fall: "fall damage",
	fire: "fire",
	lava: "lava",
	drowning: "drowning",
	starvation: "starvation",
	suffocation: "suffocation",
	thorns: "thorns",
	magic: "magic",
	lightning: "lightning",
	freezing: "freezing",
	void: "the void",
	falling_block: "a falling block",
	other: "damage",
};

/** A hit as the conversation is told it: `Hurt 3: zombie, 2 blocks left`, `Hurt 4: fall damage`. The attacker is there only when a frame showed it. */
export const hurtText = ({ cause, amount, attacker }: Extract<GameEvent, { kind: "hurt" }>): string => {
	const what =
		attacker === undefined ? HURT_WORDS[cause] : `${attacker.kind}${attacker.blocks === undefined ? "" : `, ${attacker.blocks} ${attacker.blocks === 1 ? "block" : "blocks"}`} ${attacker.side}`;

	return `Hurt ${amount}: ${what}.`;
};

/** A death as the conversation is told it: the game's death line (`deathLines`), what became of the respawn press, and the frame kept of the death screen, if one was (none in a run with frames off). */
const deathText = ({ frame, respawn }: Death, line: string): string => {
	const pressed = respawn.ok ? "The runtime pressed respawn." : `The runtime's respawn press failed: ${respawn.error.kind}.`;

	return frame === null ? `${line}. ${pressed}` : `${line}. ${pressed} The death screen is frame ${frame}.`;
};

/** `Heartbeat h1: NOTE`, `Heartbeat h2 (every 5m): NOTE`, or `Heartbeat h1.` with no note. */
const heartbeatText = ({ id, everyMs, note }: HeartbeatFired): string => `Heartbeat ${id}${everyMs === null ? "" : ` (every ${delayText(everyMs)})`}${note === null ? "." : `: ${note}`}`;

const ranS = ({ startedAt, end }: EndedBash): string => ((Date.parse(end.at) - Date.parse(startedAt)) / 1000).toFixed(1);

/** An event's text, with the time it happened in front, given `playedMs` played by then; an event that carries no time of its own happened as it is put in. */
const eventText = (event: MainLoopEvent, playedMs: (agoMs: number) => number, facts: readonly string[] = []): string => {
	const nowMs = Date.now();
	const at = (time: string, text: string): string => timed(time, playedMs(Math.max(0, nowMs - Date.parse(time))), text);
	const now = new Date(nowMs).toISOString();

	switch (event.kind) {
		case "run-started":
			return at(now, runStarted(event.objective, event.seconds));
		case "run-continued":
			return at(now, runContinued(event.objective, event.leftSeconds, event.why, event.transcript));
		case "chat":
			return at(event.event.time, `Chat from ${event.event.sender}: ${event.event.text}`);
		case "server":
			return at(event.event.time, `Server message: ${event.event.text}`);
		case "note":
			return at(event.event.time, notesText(event.delivery));
		case "heartbeat":
			return at(event.beat.time, heartbeatText(event.beat));
		case "whisper":
			return at(event.event.time, `Whisper from ${event.event.from}: ${event.event.text}`);
		case "hurt":
			return at(event.event.time, hurtText(event.event));
		case "disconnected":
			return at(event.event.time, `Disconnected from the server: ${event.event.reason}. ${event.event.rejoining ? "The game client is trying to rejoin." : "The game client will not rejoin."}`);
		case "reconnected":
			return at(event.event.time, `Back on the server after ${event.event.attempts} ${event.event.attempts === 1 ? "try" : "tries"}. The player is where the server put it.`);
		case "bash-ended":
			return at(event.record.end.at, `bash ${event.record.id} ended: ran ${ranS(event.record)} s, ${endedText(event.record, event.left)}`);
		case "env-restarted":
			return at(now, "The sandbox environment had ended, and a fresh one started: every process that ran in it was killed. /work is kept.");
		case "death":
			return at(event.death.at, deathText(event.death, event.line));
		case "nudge":
			return at(now, [`The run is still going: ${duration(Math.ceil(event.leftMs / 1000))} left. Nothing of yours is running.`, ...facts, NUDGE_CLOSE].join("\n"));
		case "context":
			return at(now, nudgeText(event.tokens));
		case "task-ended":
			return at(now, taskText(event.task, event.end.state, event.end.text, `Background task ${event.end.state === "completed" ? "completed" : "failed"}: ${event.description}`));
	}
};

const twoDigits = (n: number): string => String(n).padStart(2, "0");

/** A message with the time it happened in front, in UTC and in play time elapsed: `[17:36:08 UTC, 1:48:30 elapsed] lamo_b drowned. ...`. */
const timed = (at: string, playedMs: number, text: string): string => `[${stamp(at, playedMs)}] ${text}`;

/** A time as the messages say it: `17:36:08 UTC, 1:48:30 elapsed`. */
const stamp = (at: string, playedMs: number): string => {
	const played = Math.floor(playedMs / 1000);

	return `${at.slice(11, 19)} UTC, ${Math.floor(played / 3600)}:${twoDigits(Math.floor((played % 3600) / 60))}:${twoDigits(played % 60)} elapsed`;
};

/** What a nudge ends with: the agent's text about stopping is read only after the run. */
const NUDGE_CLOSE = "Text you write about stopping is read only after the run, not during it: say it once, then get back to work.";

/** The bounds of the post-run turn: how long it may take, and how many output tokens its replies may use in all. */
export type PostRunLimits = { ms: number; outputTokens: number };

export const POST_RUN_LIMITS: PostRunLimits = { ms: 600_000, outputTokens: 60_000 };

/** The first event of a run, which starts its first turn: the objective and the time limit, `seconds` of play. */
export const runStarted = (objective: string, seconds: number): string => `${objectiveText(objective)}\n\nThe run has started. Its time limit is ${duration(seconds)} of play.`;

/**
 * The first event of a continued run, in place of `runStarted`: the objective, the run stopped, `why`, and goes on with `leftSeconds` of play left in a new
 * conversation that starts from `transcript`.
 */
export const runContinued = (objective: string, leftSeconds: number, why: string, transcript: string): string =>
	`${objectiveText(objective)}\n\nThe run continues after it stopped (${why}). It is the same run, with ${duration(leftSeconds)} of play left. The player and the world are as they were at the stop. /work is as it was, but nothing of yours runs: every process was ended, bash ids start again from 1, and the earlier bash logs are gone. Your conversation before the stop, as far as it is kept, follows.\n\n<earlier-conversation>\n${transcript}\n</earlier-conversation>`;

/** The one event of the post-run turn. */
export const RUN_OVER =
	"The run is over, and game input is closed. Files and bash still work. If the SDK, the tools or the docs got in your way, file each problem with papercut. Then leave things better for your later runs: /work/skills and /work/notes are kept for them. Fix or add programs in /work/skills, each starting with a header comment that says what it does, how to call it and what it returns. Write short lessons in /work/notes/NAME.md: what happened, with times, and what to do differently. Then write extensively about how you felt about the run.";

/** How the post-run turn ended: the conversation ended its turn, a limit of `PostRunLimits` passed, or the run was stopped. */
type PostRunEnd = "turn-ended" | "time" | "tokens" | "stopped";

/** One id per event, so an event submitted twice goes into the conversation once. */
const requestIdOf = (event: MainLoopEvent): string =>
	event.kind === "chat" || event.kind === "server" || event.kind === "note" || event.kind === "whisper" || event.kind === "hurt" || event.kind === "disconnected" || event.kind === "reconnected"
		? `${event.kind}-${event.event.seq}`
		: event.kind === "heartbeat"
			? `heartbeat-${event.beat.id}-${event.beat.count}`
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
								: event.kind === "task-ended"
									? `${event.task}-ended-${event.turn}`
									: event.kind;

/** `text` cut at `MAX_RESULT_CHARS`, the cut saying how much went and, for a bash command, the `log` that has its whole output. */
const clip = (text: string, log?: string): string =>
	text.length <= MAX_RESULT_CHARS ? text : `${text.slice(0, MAX_RESULT_CHARS)}\n[${text.length - MAX_RESULT_CHARS} more characters cut${log === undefined ? "" : `; the whole output is in ${log}`}]`;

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

/** How a task child's turn ended: its answer, the last text of its last reply, or why it has none. */
export type TaskEnd = { state: "completed" | "error"; text: string };

/** What the task tool answers, and the message a background task's end sends, as opencode's task tool writes them. */
const taskText = (id: string, state: "running" | TaskEnd["state"], text: string, summary?: string): string =>
	[
		`<task id="${id}" state="${state}">`,
		...(summary === undefined ? [] : [`<summary>${summary}</summary>`]),
		state === "error" ? "<task_error>" : "<task_result>",
		text,
		state === "error" ? "</task_error>" : "</task_result>",
		"</task>",
	].join("\n");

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

/** The first message of a task child, fresh or forked. */
export const subagentTask = (prompt: string): string => `You are a subagent with task '${prompt}'`;

/** Seconds as the prompt says them, in hours, minutes and seconds: "8 hours", "1 hour 30 minutes", "45 seconds". */
const duration = (seconds: number): string => {
	const parts: [number, string][] = [
		[Math.floor(seconds / 3600), "hour"],
		[Math.floor((seconds % 3600) / 60), "minute"],
		[seconds % 60, "second"],
	];

	return parts.flatMap(([count, unit]) => (count === 0 ? [] : [`${count} ${unit}${count === 1 ? "" : "s"}`])).join(" ");
};

/** The folders a run may have beyond its workspace: the game wiki at /work/wiki and the library at /library. */
export type RunFolders = { wiki?: boolean; library?: boolean };

/**
 * The paragraphs of the system prompt, the main conversation's and a fresh task child's alike: the player, the sandbox, the workspace, the wiki and the library when the run has them
 * (facts, not advice: ADR-0050, ADR-0051), what to do with an objective out of reach (Aditya, 2026-11-22; with a library it also says that what the agent learns and writes in /work/skills carries over), the SDK, the messages and `papercut`.
 */
const sandboxParagraphs = (player: string | null, folders: RunFolders): string[] => [
	`You are a player in Minecraft${player === null ? "" : `, named ${player}`}. You act in the game by writing and running TypeScript. You act in a sandbox you own with no internet access.`,
	`Your workspace is /work, and what you write there stays for the whole run. Your programs go in /work/code and run with \`bun run\`. \`tsc\` checks their types. /work/code starts with example programs. /work/docs starts with the SDK's README.md, which lists them at its top.${folders.wiki === true ? ` ${WIKI_POINTER}` : ""}`,
	...(folders.library === true
		? [
				"/library is a read-only folder of notes and programs kept from earlier runs; /library/README.md lists them. /work/skills and /work/notes are kept for your later runs: save programs worth reusing in /work/skills, each with a header saying what it does, how to call it and what it returns, and lessons in /work/notes.",
			]
		: []),
	`If the objective is out of reach, get as far toward it as you can${folders.library === true ? "; what you learn and the programs you write in /work/skills can carry over to later runs" : ""}.`,
	'To act in the game, use `import { mcsdk } from "mcsdk"`. Its source and doc comments are at /node_modules/mcsdk.',
	"Messages arrive while you work. Each starts with the UTC time it happened and the play time elapsed. /work/docs/HARNESS.md says how turns, bash commands and messages work.",
	"If something in the SDK or the harness gets in your way, report it with `papercut` (`papercut -h` shows how).",
];

/**
 * The system prompt: what the agent can do, and nothing on how to do it well (ADR-0042). It says the run's rules, that no one answers during it or reads the
 * replies, and its end, at the time limit or when the objective is met; the objective and the time limit are in the first message (`runStarted`). Its advice is to start
 * experimenting right away (Aditya, 2026-10-28) and to use subagents through the task tool (Aditya, 2026-11-15). It names the sandbox, the workspace, the SDK,
 * the messages and the `papercut` command, and points at the docs, and at the wiki and the library when the run has them; the tools describe themselves.
 */
export const systemPrompt = (player: string | null, team?: Pick<Team, "roster">, folders: RunFolders = {}): string => {
	const [first, ...rest] = sandboxParagraphs(player, folders);

	const silence =
		team === undefined
			? "No one answers questions or gives directions during the run, and no one reads your replies; only your tool calls act."
			: `No one outside your team answers questions or gives directions during the run, and no one reads your replies; only your tool calls act. You are one of ${team.roster.filter((member) => member.outside !== true).length} players on one team; your teammates are named in /work/docs/HARNESS.md, and they read what you say in the game's chat.`;

	return [
		first,
		`${silence} The run ends at its time limit or when the objective is met. Start experimenting right away. Each of your turns can take a while to come back, so make each one count: write complete programs that run for minutes, handle what can go wrong (mobs, low health, getting stuck, a full inventory) and report back with mcsdk.core.notify, rather than taking many small steps. You are able to use subagents with the task tool as you need, to parallelize work and to minimize what ends up in your context window.`,
		...rest,
	].join("\n\n");
};

/** A fresh task child's system prompt: the main one without the run's rules and advice, as the child works on its task, not on the run's objective. */
export const subagentPrompt = (player: string | null, folders: RunFolders = {}): string => sandboxParagraphs(player, folders).join("\n\n");

/** What a tool call answers: the text the model gets, whether it went well, the attributes of its trace span, and for a bash command the log of its whole output. */
type ToolDone = { text: string; ok: boolean; attrs?: Record<string, Json>; log?: string };

/**
 * A subagent the task tool started: its task id, its conversation, the container of its turn in progress, that turn's end while it runs, the span of the
 * task call that started or resumed it, and how many prompts it got.
 */
type TaskChild = { id: string; description: string; conversation: Conversation; env: SandboxEnv | null; turn: Promise<TaskEnd> | null; parent: string; prompts: number };

/** A sandbox environment that says whether it has ended: its container crashed or was cleaned up. */
export type SandboxEnv = ExecutionEnv & { readonly closed: boolean };

export type MainLoopOptions = {
	runtime: Runtime;
	storage: Storage;
	models: Models;
	model: ModelRef;
	alias: string;
	effort?: "low" | "medium" | "high" | "max";
	instructions: string;
	/** The system prompt of a fresh task child (`subagentPrompt`); `instructions` unless given. */
	subagentInstructions?: string;
	/** The tools disabled in the main conversation. */
	disabled: readonly ToolName[];
	/** Starts the main conversation's sandbox environment, where `bash`, `read`, `write` and `edit` act: at open, and again at the next use after one ended. `stop` cleans up the newest. */
	startEnv: () => Promise<SandboxEnv>;
	/** Starts a separate container on the restricted fork socket, for a fork or a task child. */
	startForkEnv?: () => Promise<SandboxEnv>;
	/** How long `bash` waits before it answers `running`; `BASH_WAIT_MS` unless given. */
	bashWaitMs?: number;
	/** Where the main conversation's turns and the bash commands are marked running, for the run's idle time, which is only measured. */
	activity?: Activity;
	/** How much of the run's time had been played `agoMs` ago, which each event says beside the time it happened. */
	playedMs: (agoMs: number) => number;
	/** How much of this segment's own time has been played, which each turn and summary says in the trace; a continued run's earlier segments are not in it. */
	segmentPlayedMs: () => number;
	/** How much of the run's time is left, which a nudge says; none is sent with none left. */
	leftMs: () => number;
	/**
	 * The run spec's compaction thresholds, over `compactionFor`'s for the model. With `prompt: "shelley"` the main conversation gets the `compact` tool
	 * and, past the background start, a message asking it to compact; pi-durable then compacts only at the blocking threshold, with the game summary where `gameSummary` is given.
	 */
	compaction?: CompactionSettings;
	/** The player's name, which starts the game's death line in chat (`openDeathLines`); null when the set names none. */
	player: string | null;
	/** The objective's milestones, in order, which a nudge says the reached ones of and the next missing one; none for a free play objective. */
	milestones?: readonly Milestone[];
	/** Nudge pacing (`openStops`), off unless given: a stop after that many turns in a row with no tool call is nudged only once it has lasted that long. */
	nudgePacing?: NudgePacing;
	/** The players of the team the run plays in, the player among them, whose milestones count for all; none for a run of one player. */
	team?: readonly string[];
	/**
	 * The run's objective, which the first message states. A game summary (every compaction prompt but `stock`) writes it word for word; with `stock`, each request
	 * after a compaction is sent it again before the summary (`pinObjective`).
	 */
	objective: string;
	/** The alias, model and effort that write the game summaries in place of the main loop's (a run spec's `compaction.summary_alias`). */
	summaryWriter?: { model: ModelRef; alias: string; effort?: "low" | "medium" | "high" | "max" } | undefined;
	/** Whether each bash result, bash end, death and nudge ends with the state the newest frame shows (`Runtime.state`), as `State: ...`, and with no state added where that conversation's last one said the same. */
	stateDump?: boolean;
	/**
	 * Whether a compaction summary request and a model call of the conversations wait for each other (`openCallGate`), for a main model on a route with a tight rate
	 * limit, where a summary's tokens and a turn's would together pass it (`tightRateLimit`). Off unless true.
	 */
	compactionApart?: boolean;
	/** False for a run with frames off: `read` refuses a file that is an image. On unless false. */
	frames?: boolean;
	/** The program of the warm runtime the `act` tool runs snippets in (`openActs`, `ACT_PROGRAM` in the container); the main conversation has the tool only when it is given. */
	act?: string;
	/** The most bytes a request on the main model's route may have (`requestBytesOf`), which bounds the images a request carries, by what its text leaves (`windowImagesIn`); no bound unless given. */
	requestBytes?: number;
	/** The most images a request on the main model's route may carry (`requestImagesOf`), which narrows the image window (`imageWindowFor`); no bound of its own unless given. */
	requestImages?: number;
	/** The format the images `read` shows the main model, its forks and its task children are in (`imageProcessorFor`); PNG unless given. */
	frameFormat?: FrameFormat;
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
	/** The newest turn of each fork and task child, which its tool calls hang under. */
	const sideTurns = new Map<ConversationId, string>();
	/** The conversations whose model request is out, and since when: a turn the run stops during has no reply to make its span from. */
	const requesting = new Map<ConversationId, Date>();
	const gate = options.compactionApart === true ? openCallGate<ConversationId>() : null;

	/** Aborts `conversation`. A model request of it still out then has no reply to make its span from, so it is traced as a turn with status `aborted` and the time it had waited. */
	const aborting = async (conversation: Pick<Conversation, "id" | "abort">): Promise<void> => {
		await conversation.abort(context);
		gate?.callEnds(conversation.id);
		const start = requesting.get(conversation.id);

		if (start === undefined) return;
		requesting.delete(conversation.id);
		const end = new Date();
		const child = children.get(conversation.id);

		await runtime.trace({
			execution: null,
			span: spanId(),
			parent: forkTasks.get(conversation.id)?.parent ?? child?.parent ?? null,
			kind: "turn",
			name: conversation.id === root.id ? "main" : child === undefined ? "fork" : "task",
			start: start.toISOString(),
			end: end.toISOString(),
			status: "aborted",
			attrs: {
				alias: options.alias,
				model: options.model.modelId,
				stopReason: "aborted",
				latencyMs: end.getTime() - start.getTime(),
				playedMs: options.segmentPlayedMs(),
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: null },
				providerTiming: null,
				cost: 0,
				error: "the model request was aborted before it answered",
				toolCalls: [],
				task: child?.id ?? null,
			},
		});
	};

	/** The task children by task id and by conversation. Each is kept for the run, to be resumed; it runs a container only during a turn. */
	const tasks = new Map<string, TaskChild>();
	const children = new Map<ConversationId, TaskChild>();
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
			parent: sideTurns.get(call.conversation) ?? turn,
			kind: "tool-call",
			name: call.name,
			start: call.start,
			end: new Date().toISOString(),
			status: call.ok ? "ok" : "error",
			attrs: call.attrs,
		});

	/** Runs one tool call as a span under the current turn, and traces it with its status. A call that throws is an error result. */
	const traced = async (tool: ToolName | "compact" | "task" | "act", run: (span: string) => Promise<ToolDone>, conversation: ConversationId): Promise<ToolExecutionResult> => {
		const span = spanId();
		const start = new Date().toISOString();
		const done = (await Result.tryPromise(() => run(span))).match({ ok: (value): ToolDone => value, err: ({ message }): ToolDone => ({ text: message, ok: false, attrs: { error: message } }) });

		await traceToolCall({ span, name: tool, conversation, start, ok: done.ok, attrs: done.attrs ?? {} });

		return { output: [{ type: "text", text: clip(done.text, done.log) }], isError: !done.ok };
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

	/** `read` for a run with frames off: a file it would show as an image, which it tells by the file's content, is refused instead, and the refusal traced. */
	const textRead = <P extends TObject<{ path: TString }>, D extends JsonValue>(registration: ToolRegistration<P, D>): ToolRegistration<P, D> => ({
		...registration,
		description: `${registration.description} This run has frames off: an image file is refused.`,
		execute: async (args, api, context) => {
			const result = await registration.execute(args, api, context);

			if (!(result.output ?? []).some((block) => block.type === "image")) return result;
			const at = new Date().toISOString();

			await runtime.trace({
				execution: null,
				span: spanId(),
				parent: sideTurns.get(api.conversationId) ?? turn,
				kind: "event",
				name: "frames-off",
				start: at,
				end: at,
				status: "refused",
				attrs: { tool: "read", path: args.path },
			});

			return { output: [{ type: "text", text: `FramesOff: ${args.path} is an image; ${FRAMES_OFF_MESSAGE}` }], isError: true };
		},
	});

	let open = true;
	const closing = new AbortController();
	let submitting = 0;
	let queued = 0;
	let inbox = Promise.resolve();

	/** Runs `step` unless the loop is stopping, after the steps before it and, during a pause, after the resume; answers whether it ran. */
	const enqueue = (step: () => Promise<void>): Promise<boolean> => {
		if (!open) return Promise.resolve(false);
		submitting += 1;

		const submitted = inbox
			.then(async () => {
				await runtime.pause.resumed(closing.signal);

				if (!open) return false;
				await step();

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

	/** Puts an event into the conversation unless the loop is stopping; answers whether it did. Events go in one at a time, in the order they came, each stamped with its time as it comes. */
	const facts = openFacts(options.player, options.milestones ?? [], options.team);

	/** Whether the end of the run has begun: a nudge that waited for the state read then goes in no more, as it would start a turn after the end of the run. */
	let ending = false;

	/** When the player's state was last read, for the reads a hit brings. */
	let lastRead = Number.NEGATIVE_INFINITY;

	/** The state the newest frame shows, `null` when the client does not answer, which `facts` hears: it tells what a death took from the inventory last read before it. */
	const readState = async (): Promise<StateDump | null> => {
		lastRead = Date.now();
		const dump = await runtime.state();

		if (dump !== null) facts.read(Date.now(), dump.state);

		return dump;
	};

	const submit = (event: MainLoopEvent): Promise<boolean> => {
		const early = event.kind === "nudge" ? null : eventText(event, options.playedMs);

		return enqueue(async () => {
			const wantsState = event.kind === "nudge" || event.kind === "death" || ((event.kind === "bash-ended" || event.kind === "heartbeat") && options.stateDump === true);
			const dump = wantsState ? await readState() : null;

			if (ending && event.kind === "nudge") return;

			if (event.kind === "death") facts.died(event.death.at, event.line, dump?.state);

			const content =
				early ??
				eventText(
					event,
					options.playedMs,
					facts.lines(dump?.state, (at) => stamp(at, options.playedMs(Math.max(0, Date.now() - Date.parse(at))))),
				);

			const text = wantsState && options.stateDump === true ? stated(content, dump?.text ?? null, root.id) : content;

			await root.submit({ type: "input", content: text, whenBusy: "steer", requestId: requestIdOf(event) }, context);
		});
	};

	const notes = openNotes();

	/** The input holding the last delivery of notes, while the conversation may not have taken it yet. */
	let notesSent: { submission: Submission; delivery: NoteDelivery } | null = null;

	/** Puts a program's note into the conversation with the notes still waiting there: an input the conversation has not taken yet is withdrawn, and its notes go in again with this one, as one event. */
	const deliverNote = (note: Extract<GameEvent, { kind: "note" }>): Promise<boolean> =>
		enqueue(async () => {
			if (notesSent !== null && (await notesSent.submission.abort(context)) === "aborted") notes.putBack(notesSent.delivery);
			notes.add(note);
			const delivery = notes.take();
			const event: MainLoopEvent = { kind: "note", event: note, delivery };

			notesSent = { submission: await root.submit({ type: "input", content: eventText(event, options.playedMs), whenBusy: "steer", requestId: requestIdOf(event) }, context), delivery };
		});

	/** No conversation, the main one or a fork, starts a model call or a tool call while the run is paused, except in the post-run turn. */
	const unpaused = async (signal: AbortSignal | undefined): Promise<void> => {
		if (postRun !== null) return;
		await runtime.pause.resumed(signal);
		signal?.throwIfAborted();
	};

	const deliver = async (event: MainLoopEvent): Promise<void> => void (await submit(event));

	/** The state text each conversation was sent last; a compaction of the main one forgets its own, as the summary may have dropped it. */
	const statesSent = new Map<ConversationId, string>();

	/** `text` and, with the state dump on, the state the newest frame shows, when the client answers, and nothing of it when `conversation` was sent the same last. */
	const withState = async (text: string, conversation: ConversationId): Promise<string> => stated(text, options.stateDump === true ? ((await readState())?.text ?? null) : null, conversation);

	/** `text` and the state `dump`; `text` alone with no dump, or when `conversation` was sent the same dump last. */
	const stated = (text: string, dump: string | null, conversation: ConversationId): string => {
		if (dump === null) return text;

		if (statesSent.get(conversation) === dump) return text;
		statesSent.set(conversation, dump);

		return `${text}\n\nState: ${dump}`;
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
	const stops = openStops(
		(nudge) => {
			const leftMs = options.leftMs();

			if (submitting > 0 || queued > 0 || leftMs <= 0) return false;
			void deliver({ kind: "nudge", nudge, leftMs });

			return true;
		},
		{ activity: options.activity, pacing: options.nudgePacing },
	);

	opened.push({ name: "stops", run: stops.stop });
	stops.paused(runtime.pause.paused());
	const unlistenPause = runtime.pause.listen(stops.paused);

	opened.push({ name: "pause watch", run: unlistenPause });
	runtime.executions.listen(stops.executions);
	opened.push({ name: "execution watch", run: () => runtime.executions.listen(null) });
	runtime.heartbeats.listen({ fired: (beat) => void deliver({ kind: "heartbeat", beat }), pending: stops.heartbeats });
	opened.push({ name: "heartbeat watch", run: () => runtime.heartbeats.listen(null) });

	const bash = openBashCommands({
		records: runtime.layout.bash,
		waitMs: options.bashWaitMs ?? BASH_WAIT_MS,
		trace: runtime.trace,
		pause: runtime.pause,
		activity: stops,
		lastInFlight: runtime.bashCalls.end,
		started: (record) => {
			runtime.bashCalls.start(record.span, record.id);
			const conversation = bashConversations.get(record.parent);
			const task = conversation === undefined ? undefined : (forkTasks.get(conversation)?.fork ?? children.get(conversation)?.id);

			if (task !== undefined) runtime.recordForkParent(record.span, task);
		},
		ended: async (record, left) => {
			const conversation = bashConversations.get(record.parent);

			bashConversations.delete(record.parent);

			if (conversation === root.id) return submit({ kind: "bash-ended", record, left });
			const child = conversation === undefined ? undefined : children.get(conversation);

			if (child !== undefined) {
				if (!open || child.turn === null) return false;
				await child.conversation.submit({ type: "input", content: eventText({ kind: "bash-ended", record, left }, options.playedMs), whenBusy: "steer", requestId: `bash-${record.id}` }, context);

				return true;
			}

			const fork = [...forkConversations].find((entry) => entry.id === conversation);

			if (!open || fork === undefined || finishedForks.has(fork.id)) return false;
			await fork.submit({ type: "input", content: eventText({ kind: "bash-ended", record, left }, options.playedMs), whenBusy: "steer", requestId: `bash-${record.id}` }, context);

			return true;
		},
	});

	const waitS = (options.bashWaitMs ?? BASH_WAIT_MS) / 1000;
	const mainModel = options.models.getModel(options.model.provider, options.model.modelId);

	if (mainModel === undefined) throw new Error(`the main loop's model ${options.model.provider}/${options.model.modelId} is not among the models`);
	const compaction = compactionFor(mainModel.contextWindow, options.compaction);
	const sent = windowImagesIn(options.requestBytes ?? Infinity, imageWindowFor(options.requestImages ?? Infinity));
	const shelley = options.compaction?.prompt === "shelley";
	const game = options.compaction?.prompt !== "stock";

	const tools = [
		fileTool(options.frames === false ? textRead(createReadTool()) : createReadTool({ images: imageProcessorFor(options.frameFormat ?? { kind: "png" }) })),
		fileTool(createWriteTool()),
		fileTool(createEditTool()),
		tool(
			"bash",
			`Runs a bash command in /work in the sandbox and waits up to ${waitS} s. A command that ends by then answers with its exit code and the tail of its output; exit code 1 with no output (a grep that found nothing) answers \`no output (exit 1)\`. One still running answers \`running, id N\`, and its end (exit code and output tail) arrives later as a message that wakes you: after starting a long command, end your turn and wait for that message instead of polling with \`sleep N; tail\`. \`async: true\` answers \`running, id N\` at once. A command's whole output goes to /work/.bash/N.log, which you can read while it runs. A process a command starts with \`&\` or nohup goes on after the command ends; the answer lists its PID. Everything still running ends with the run. Stop a command or such a process with kill or pkill. \`timeout\` (seconds) kills the command after that long, and its answer says so; everything it wrote is in the log, and a program piped into tail, head or grep gets to write what it has first.`,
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
					return {
						text: await withState(
							`running, id ${record.id}. Output so far is in ${record.log}. Its end arrives as a message that wakes you, so end your turn rather than polling it with sleep.`,
							api.conversationId,
						),
						ok: true,
						attrs: { bash: record.id, running: true },
						log: record.log,
					};
				const { status } = answer.record.end;

				return {
					text: await withState(endedText(answer.record, answer.left), api.conversationId),
					ok: status.kind === "exited" && (status.code === 0 || endedQuietlyWithOne(answer.record)),
					attrs: { bash: record.id, running: false },
					log: record.log,
				};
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
				parent: sideTurns.get(api.conversationId) ?? task.parent,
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
			traced("compact", () => compact(args, { conversation: root, keepRecentTokens: compaction.keepRecentTokens, sent, compacted }, api.callId, hookContext), api.conversationId),
	});

	/** How a child's turn ended, from its last reply: its last text, or the error it ended with, as opencode says it. */
	const taskEnd = async (child: TaskChild): Promise<TaskEnd> => {
		const last = (await child.conversation.context(context)).messages.findLast((message) => message.role === "assistant");

		if (last === undefined || last.stopReason === "aborted") return { state: "error", text: "Task cancelled" };

		if (last.stopReason === "error") return { state: "error", text: `Subagent failed (task_id: ${child.id}): ${last.errorMessage ?? "the model call failed"}` };

		return { state: "completed", text: last.content.findLast((block) => block.type === "text")?.text ?? "" };
	};

	/** Turn `number` of a child, on `prompt`, in a container started for it and ended with it; `release` frees its slot at the end. While it runs, the run is not at a stop. */
	const runTaskTurn = async (child: TaskChild, prompt: string, number: number, startEnv: () => Promise<SandboxEnv>, release: () => void): Promise<TaskEnd> => {
		const running = stops.begin();

		try {
			child.env = await startEnv();

			if (!open) return { state: "error", text: "Task cancelled" };
			await child.conversation.submit({ type: "input", content: prompt, requestId: `${child.id}-${number}` }, context);
			await child.conversation.waitForIdle(context);

			return await taskEnd(child);
		} catch (error) {
			return { state: "error", text: `Subagent failed (task_id: ${child.id}): ${error instanceof Error ? error.message : String(error)}` };
		} finally {
			child.turn = null;
			release();
			running();
			await child.env?.cleanup(context);
			child.env = null;
		}
	};

	/** A new child: a fresh conversation with the subagent prompt and the file tools and bash, or with `fork` a copy of the main conversation as it is. */
	const startChild = async (description: string, fork: boolean, parent: string): Promise<TaskChild> => {
		const agent = { tools: [...tools, taskTool] };
		let conversation: Conversation;

		if (fork) {
			const at = (await root.context(context)).entries.at(-1)?.id;

			if (at === undefined) throw new Error("the main conversation has no committed entry to fork");
			conversation = await root.fork(at, { ownership: { kind: "ownerless" }, agent }, context);
		} else {
			conversation = await harness.createConversation(
				{
					ownership: { kind: "ownerless" },
					agent: { model: options.model, thinkingLevel: options.effort ?? "medium", instructions: options.subagentInstructions ?? options.instructions, tools },
				},
				context,
			);
			await conversation.commit(async (tx) => {
				(await tx.doc(ToolPolicy, conversation.id)).disabled = [...options.disabled];
			}, context);
		}

		const child: TaskChild = { id: `task-${tasks.size + 1}`, description, conversation, env: null, turn: null, parent, prompts: 0 };

		tasks.set(child.id, child);
		children.set(conversation.id, child);

		return child;
	};

	/**
	 * The task tool, after opencode 1.19.5's: starts a child, fresh or forked, or resumes one by `task_id`, and answers with its answer, or at once with
	 * `background`, the end then arriving as a message. Only the main conversation starts children; a forked child keeps the tool, and its calls are refused.
	 */
	const taskTool: ToolRegistration<typeof TaskArgs, JsonValue> = defineTool({
		name: "task",
		description: TASK_DESCRIPTION,
		parameters: TaskArgs,
		executionMode: "parallel",
		execute: (args, api, { abortSignal }) =>
			traced(
				"task",
				async (span): Promise<ToolDone> => {
					if (api.conversationId !== root.id) return { text: "Subagents can't start subagents: only the main agent can use the task tool.", ok: false };

					if (args.fork === true && args.task_id !== undefined) return { text: "fork starts a new task: it can't be given with task_id.", ok: false };
					const known = args.task_id === undefined ? undefined : tasks.get(args.task_id);

					if (known !== undefined && known.turn !== null) {
						await known.conversation.submit({ type: "input", content: args.prompt, whenBusy: "steer", requestId: `${known.id}-${++known.prompts}` }, context);

						return { text: taskText(known.id, "running", TASK_UPDATED, "Background task updated"), ok: true, attrs: { task: known.id, background: true } };
					}

					const startEnv = options.startForkEnv;

					if (startEnv === undefined) return { text: "No environment is configured for subagents.", ok: false };
					const release = runtime.forks.slot();

					if (release === null) return { text: "No free subagent slot: wait for a running subagent to end.", ok: false };
					let child: TaskChild;

					try {
						child = known ?? (await startChild(args.description, args.fork === true, span));
					} catch (error) {
						release();
						throw error;
					}

					child.parent = span;
					const number = ++child.prompts;
					const turn = runTaskTurn(child, known === undefined ? subagentTask(args.prompt) : args.prompt, number, startEnv, release);
					const attrs = { task: child.id, background: args.background === true, fork: args.fork === true, resumed: known !== undefined };

					child.turn = turn;

					if (args.background === true) {
						void turn.then((end) => (postRun === null ? deliver({ kind: "task-ended", task: child.id, description: args.description, turn: number, end }) : undefined));

						return { text: taskText(child.id, "running", TASK_STARTED, "Background task started"), ok: true, attrs };
					}

					const cancel = () => void aborting(child.conversation);

					abortSignal?.addEventListener("abort", cancel, { once: true });

					try {
						const end = await turn;

						return end.state === "completed" ? { text: taskText(child.id, "completed", end.text), ok: true, attrs } : { text: end.text, ok: false, attrs };
					} finally {
						abortSignal?.removeEventListener("abort", cancel);
					}
				},
				api.conversationId,
			),
	});

	const acts = openActs(options.act);

	/** The act tool: the main conversation's way to sense and act several times a second, with no new process per call (`openActs`). */
	const actTool = defineTool({
		name: "act",
		description: ACT_DESCRIPTION,
		parameters: ActArgs,
		executionMode: "sequential",
		execute: (args, api, { abortSignal }) =>
			traced(
				"act",
				async (span): Promise<ToolDone> => {
					if (api.conversationId !== root.id) return { text: "Only the main agent can use act.", ok: false };
					const answer = await acts.run(args.code, { env: await currentEnv(), span, timeoutMs: (args.timeout ?? ACT_TIMEOUT_MS / 1000) * 1000, signal: abortSignal });

					if (answer.kind === "failed") return { text: answer.message, ok: false, attrs: { started: answer.started, error: answer.message } };
					const { reply } = answer;
					const head = `act ${reply.act}: ${reply.ok ? "ok" : "threw"} in ${reply.ms} ms`;
					const text = [head, reply.result, reply.output === "" ? "" : `Output:\n${reply.output}`].filter((part) => part !== "").join("\n");

					return { text: stated(text, options.stateDump === true ? reply.state : null, api.conversationId), ok: reply.ok, attrs: { act: reply.act, ms: reply.ms, started: answer.started } };
				},
				api.conversationId,
			),
	});

	const mainTools = [...tools, ...(shelley ? [compactTool] : []), taskTool, ...(options.act === undefined ? [] : [actTool])];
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

	const compacted = (): void => {
		nudges?.compacted();
		statesSent.delete(root.id);
	};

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
						const endedFork = api.conversationId !== root.id && !children.has(api.conversationId) && (fork === undefined || finishedForks.has(api.conversationId));
						const notSelected = fork !== undefined && call.name !== "fork_answer" && !(fork.tools ?? []).some((name) => name === call.name);

						if (!endedFork && !notSelected && !(policy?.disabled ?? []).some((name) => name === call.name)) return undefined;
						const at = new Date().toISOString();

						await runtime.trace({
							execution: null,
							span: spanId(),
							parent: sideTurns.get(api.conversationId) ?? turn,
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
						await gate?.callStarts(api.conversationId, abortSignal);
						requesting.set(api.conversationId, new Date());

						const messages = sent(request.messages);

						return { messages: game || api.conversationId !== root.id ? messages : pinObjective(messages, options.objective) };
					},
					afterResponse: async (message: AssistantMessage, api) => {
						const end = new Date();
						requesting.delete(api.conversationId);
						gate?.callEnds(api.conversationId);

						const span = spanId();
						const fork = forkTasks.get(api.conversationId);
						const child = children.get(api.conversationId);

						if (api.conversationId === root.id) turn = span;
						else sideTurns.set(api.conversationId, span);

						if (api.conversationId === root.id && end.getTime() - carriedAt >= CARRY_EVERY_MS) {
							carriedAt = end.getTime();
							void saveCarry().catch((error: Error) => console.error(`main loop: carry export: ${error.message}`));
						}

						if (api.conversationId === root.id && postRun === null) lastTurnAt = end;

						if (api.conversationId === root.id && postRun === null && message.stopReason !== "error" && message.stopReason !== "aborted")
							stops.replied(message.content.some((block) => block.type === "toolCall"));

						await runtime.trace({
							execution: null,
							span,
							parent: fork?.parent ?? child?.parent ?? (api.conversationId === root.id ? (postRun?.span ?? null) : null),
							kind: "turn",
							name: api.conversationId === root.id ? "main" : child === undefined ? "fork" : "task",
							start: new Date(end.getTime() - (message.durationMs ?? 0)).toISOString(),
							end: end.toISOString(),
							status: message.stopReason === "error" || message.stopReason === "aborted" ? "error" : "ok",
							attrs: {
								alias: options.alias,
								model: message.model,
								stopReason: message.stopReason,
								latencyMs: message.durationMs ?? null,
								playedMs: options.segmentPlayedMs(),
								tokens: {
									input: message.usage.input,
									output: message.usage.output,
									cacheRead: message.usage.cacheRead,
									cacheWrite: message.usage.cacheWrite,
									reasoning: message.usage.reasoning ?? null,
								},
								providerTiming: takeProviderTiming(message.responseId),
								cost: message.usage.cost.total,
								error: message.errorMessage ?? null,
								toolCalls: message.content.flatMap((block) => (block.type === "toolCall" ? [block.name] : [])),
								task: child?.id ?? null,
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

	const writer = game ? options.summaryWriter : undefined;
	const summaryModel = writer === undefined ? mainModel : options.models.getModel(writer.model.provider, writer.model.modelId);

	if (summaryModel === undefined) throw new Error(`the compaction summaries' model ${writer?.model.provider}/${writer?.model.modelId} is not among the models`);

	if (game) {
		const run = { objective: options.objective, timeLeft: () => duration(Math.max(0, Math.ceil(options.leftMs() / 1000))) || "none" };
		const maxTokens = Math.min(Math.floor(0.8 * compaction.reserveTokens), summaryModel.maxTokens);
		const by = writer ?? { model: options.model, effort: options.effort };

		registry.install(
			defineExtension({
				name: "game-summary",
				hooks: [
					hook(CompactionTask, {
						beforeCompact: (summarized, api, hookContext) =>
							api.conversationId === root.id ? gameSummary(summarized.messages, run, { models: api.models, model: by.model, effort: by.effort ?? "medium", maxTokens }, hookContext) : undefined,
					}),
				],
			}),
		);
	}

	const harness = await Harness.open(
		options.storage,
		{
			models: reportingSummaries(
				options.models,
				({ message, start, end }) => {
					compacted();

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
							alias: writer?.alias ?? options.alias,
							model: message.model,
							stopReason: message.stopReason,
							latencyMs: end.getTime() - start.getTime(),
							playedMs: options.segmentPlayedMs(),
							tokens: {
								input: message.usage.input,
								output: message.usage.output,
								cacheRead: message.usage.cacheRead,
								cacheWrite: message.usage.cacheWrite,
								reasoning: message.usage.reasoning ?? null,
							},
							providerTiming: takeProviderTiming(message.responseId),
							cost: message.usage.cost.total,
							error: message.errorMessage ?? null,
						},
					});
				},
				gate,
			),
			registry,
			settings: { compaction: shelley ? { ...compaction, backgroundTokens: 0 } : compaction, steeringMode: "all", followUpMode: "all" },
			env: ({ conversationId }): SandboxEnv | Promise<SandboxEnv> | undefined =>
				conversationId === root.id ? currentEnv() : (forkEnvs.get(conversationId) ?? children.get(conversationId)?.env ?? undefined),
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
			void aborting(fork);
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
			await aborting(fork);
			await forkEnv.cleanup(context);
			forkEnvs.delete(fork.id);
			task.signal.removeEventListener("abort", cancel);
			forkTasks.delete(fork.id);
			sideTurns.delete(fork.id);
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
	const deathLines = openDeathLines(options.player);

	/** When the conversation was last told of a hit of each cause that had no attacker in view: fire and lava hurt every half second, and one line each time would drown the rest. */
	const toldHurt = new Map<HurtCause, number>();

	const worthTelling = (event: Extract<GameEvent, { kind: "hurt" }>): boolean => {
		if (event.attacker !== undefined) return true;
		const at = Date.parse(event.time);
		const last = toldHurt.get(event.cause);

		if (last !== undefined && at - last < SAME_HURT_MS) return false;
		toldHurt.set(event.cause, at);

		return true;
	};

	/** Chat from others, the programs' notes and whispers reach the conversation as they arrive, and so do hits and the loss of the connection; the player's own chat does not. */
	const readChat = async (): Promise<void> => {
		let cursor = head.cursor;

		while (reading) {
			const batch = await runtime.events.read(cursor, 1000);

			cursor = batch.cursor;

			for (const event of batch.events) {
				if (!reading) break;

				if (event.kind === "death") deathLines.death(event);

				if (event.kind === "server") facts.advancement(event.text);

				if (event.kind === "hurt" && Date.now() - lastRead >= HURT_READ_MS) void readState();

				if (event.kind === "chat" && !event.own) void deliver({ kind: "chat", event });

				if (event.kind === "server") void deathLines.chat(event).then((chat) => (chat ? deliver({ kind: "server", event }) : undefined));

				if (event.kind === "note") void deliverNote(event);

				if (event.kind === "whisper" && !event.own) void deliver({ kind: "whisper", event });

				if (event.kind === "hurt" && worthTelling(event)) void deliver({ kind: "hurt", event });

				if (event.kind === "disconnected") void deliver({ kind: "disconnected", event });

				if (event.kind === "reconnected") void deliver({ kind: "reconnected", event });
			}
		}
	};

	const intake = readChat();

	runtime.deaths.listen((death) => void deathLines.line(death.seq, death.at).then((line) => deliver({ kind: "death", death, line: line ?? `${options.player ?? "The player"} died` })));

	return {
		deliver,
		lastTurnAt: () => lastTurnAt,
		nudges: stops.sent,
		stoppedMs: stops.stoppedMs,
		postRun: async (limits, signal) => {
			ending = true;
			stops.stop();
			runtime.executions.listen(null);
			runtime.heartbeats.listen(null);
			reading = false;
			runtime.deaths.listen(null);
			runtime.forks.listen(null);
			await runtime.closeGame();
			await Promise.all([...forkConversations, ...[...tasks.values()].map((child) => child.conversation)].map((conversation) => aborting(conversation)));
			await aborting(root);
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

				if (ended !== "turn-ended") await aborting(root);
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
			ending = true;
			open = false;
			closing.abort();
			unlistenPause();
			stops.stop();
			runtime.executions.listen(null);
			runtime.heartbeats.listen(null);
			reading = false;
			runtime.forks.listen(null);
			runtime.deaths.listen(null);

			return runSteps([
				{ name: "chat intake", run: () => intake },
				{ name: "conversation", run: () => aborting(root) },
				{ name: "turn watch", run: stopWatch },
				{ name: "bash commands", run: () => bash.stop() },
				{ name: "environment", run: () => env.cleanup(context) },
				{
					name: "forks",
					run: async () => {
						await Promise.all([...forkConversations].map((fork) => aborting(fork)));
						await Promise.all(activeForks);
					},
				},
				{
					name: "subagents",
					run: async () => {
						await Promise.all([...tasks.values()].map((child) => aborting(child.conversation)));
						await Promise.all([...tasks.values()].map((child) => child.turn));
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
