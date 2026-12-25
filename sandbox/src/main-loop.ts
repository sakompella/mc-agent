import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { AssistantMessage, Message, Models } from "@earendil-works/pi-ai";
import { createRegistry, defineExtension, GenerationTask, Harness, hook, type ModelRef, type Storage, type Submission } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { TaggedError } from "better-result";
import { writeFileSync } from "node:fs";
import type { GameEvent } from "../../mcsdk/src/public-events.ts";
import type { CompactionSettings } from "../../liveeval/src/run-spec.ts";
import { openCarry } from "./carry.ts";
import type { FrameFormat } from "./frame-format.ts";
import type { Activity } from "./idle.ts";
import { windowImagesIn } from "./image-window.ts";
import { type NoteDelivery, openNotes } from "./notes.ts";
import { openFacts, type Milestone } from "./run-facts.ts";
import type { Runtime } from "./runtime.ts";
import { once, runSteps, type Step, type StepFailure } from "./steps.ts";
import { type NudgePacing, openStops } from "./stops.ts";
import type { ToolName } from "./tool-names.ts";
import { spanId } from "./trace.ts";
import { openActTool } from "./main-loop/act-tool.ts";
import { openBashTool } from "./main-loop/bash-tool.ts";
import { type LoopCompaction, openCompaction } from "./main-loop/loop-compaction.ts";
import { deliver, type LoopContext, unpaused } from "./main-loop/context.ts";
import { eventText, type MainLoopEvent, requestIdOf, stamp } from "./main-loop/event-text.ts";
import { fileTools } from "./main-loop/file-tools.ts";
import { forkAnswerTool } from "./main-loop/fork-answer-tool.ts";
import { openGameIntake } from "./main-loop/game-intake.ts";
import { type PostRunLimits, postRunTurn, spentOn } from "./main-loop/post-run.ts";
import { openStateDumps } from "./main-loop/state-dumps.ts";
import { listenForks, openSubagents, subagentEnv } from "./main-loop/subagents.ts";
import { openTaskTool } from "./main-loop/task-tool.ts";
import { applyToolPolicy, toolPolicyHook } from "./main-loop/tool-policy.ts";
import { aborting, failed, traceTurn } from "./main-loop/turn-trace.ts";

/** A sandbox environment that says whether it has ended: its container crashed or was cleaned up. */
export type SandboxEnv = ExecutionEnv & { readonly closed: boolean };

export type MainLoopOptions = {
	runtime: Runtime;
	storage: Storage;
	models: Models;
	model: ModelRef;
	alias: string;
	effort?: "low" | "medium" | "high" | "max";
	/** Whether the model has a price (`ModelAlias.priced`); a turn of one without records its cost as unknown, null. Priced unless false. */
	priced?: boolean;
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
	/** The alias, model, effort and whether the model has a price, of the game summaries' writer in place of the main loop's (a run spec's `compaction.summary_alias`). */
	summaryWriter?: { model: ModelRef; alias: string; effort?: "low" | "medium" | "high" | "max"; priced?: boolean } | undefined;
	/** Whether each bash result, bash end, death and nudge ends with the state the newest frame shows (`Runtime.state`), as `State (1:48:30 elapsed, 0:11:30 left): ...`, or says the state is unavailable when the client did not answer, and with no state added where that conversation's last one said the same (`StateDumps.stated`). */
	stateDump?: boolean;
	/** False for a run with frames off: `read` refuses a file that is an image, as it does when the main model's `input` has no images. On unless false. */
	frames?: boolean;
	/** The program of the warm runtime the `act` tool runs snippets in (`openActs`, `ACT_PROGRAM` in the container); the main conversation has the tool only when it is given. */
	act?: string;
	/** The most bytes a request on the main model's route may have (`requestBytesOf`), which bounds the images a request carries, by what its text leaves (`windowImagesIn`); no bound unless given. */
	requestBytes?: number;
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

/** The main conversation's events, put in one at a time, in the order they came, each after the run's pause; `end` marks the start of the run's end, and `close` stops waiting for the pause. */
const openInbox = (loop: LoopContext, facts: ReturnType<typeof openFacts>) => {
	const { options } = loop;
	const closing = new AbortController();
	let submitting = 0;
	let inbox = Promise.resolve();
	/** Whether the end of the run has begun: a nudge that waited for the state read then goes in no more, as it would start a turn after the end of the run. */
	let ending = false;

	/** Runs `step` unless the loop is stopping, after the steps before it and, during a pause, after the resume; answers whether it ran. */
	const enqueue = (step: () => Promise<void>): Promise<boolean> => {
		if (!loop.open) return Promise.resolve(false);
		submitting += 1;

		const submitted = inbox
			.then(async () => {
				await options.runtime.pause.resumed(closing.signal);

				if (!loop.open) return false;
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
	const submit = (event: MainLoopEvent): Promise<boolean> => {
		const early = event.kind === "nudge" ? null : eventText(event, options.playedMs);

		return enqueue(async () => {
			const wantsState = event.kind === "nudge" || event.kind === "death" || ((event.kind === "bash-ended" || event.kind === "heartbeat") && options.stateDump === true);
			const dump = wantsState ? await loop.states.read() : null;

			if (ending && event.kind === "nudge") return;

			if (event.kind === "death") facts.died(event.death.at, event.line, dump?.state);

			const content =
				early ??
				eventText(
					event,
					options.playedMs,
					facts.lines(dump?.state, (at) => stamp(at, options.playedMs(Math.max(0, Date.now() - Date.parse(at))))),
				);

			const text = wantsState ? loop.states.stated(content, dump?.text ?? null, loop.root().id) : content;

			await loop.root().submit({ type: "input", content: text, whenBusy: "steer", requestId: requestIdOf(event) }, context);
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

			notesSent = { submission: await loop.root().submit({ type: "input", content: eventText(event, options.playedMs), whenBusy: "steer", requestId: requestIdOf(event) }, context), delivery };
		});

	return {
		submit,
		deliverNote,
		/** Whether an event is on its way into the conversation. */
		submitting: (): boolean => submitting > 0,
		end: (): void => {
			ending = true;
		},
		/** Stops the wait for the pause's end. */
		close: (): void => closing.abort(),
	};
};

/** The main conversation's sandbox environment, started at once and again at the next use after one ended; `cleanup` cleans up the newest. */
const openMainEnv = async (options: MainLoopOptions, restarted: (restart: number) => void) => {
	let env = await options.startEnv();
	let restarts = 0;
	let restarting: Promise<SandboxEnv> | null = null;

	return {
		/** The live environment; one that ended is replaced by a fresh one, once however many calls ask, and `restarted` hears it. */
		current: (): SandboxEnv | Promise<SandboxEnv> => {
			if (!env.closed) return env;

			restarting ??= options
				.startEnv()
				.then((fresh) => {
					env = fresh;
					restarted(++restarts);

					return fresh;
				})
				.finally(() => {
					restarting = null;
				});

			return restarting;
		},
		cleanup: (): Promise<void> => env.cleanup(context),
	};
};

/**
 * The hook of each model request and reply: no request starts while the run is paused (`unpaused`), each is sent its images within the request's bytes (`sent`) and its
 * compaction's messages, and each reply is a `turn` line of the trace. A main reply also writes the carried transcript, counts for the stops and the compaction's
 * nudge before the post-run turn, and for the post-run turn's limit in it; `replied` hears it before its trace line.
 */
const generationHook = (loop: LoopContext, compaction: LoopCompaction, sent: (messages: readonly Message[]) => readonly Message[], replied: (message: AssistantMessage, end: Date) => void) =>
	hook(GenerationTask, {
		beforeRequest: async (request, api, { abortSignal }) => {
			await unpaused(loop, abortSignal);
			loop.requesting.set(api.conversationId, new Date());

			return { messages: compaction.request(sent(request.messages), api.conversationId) };
		},
		afterResponse: async (message: AssistantMessage, api) => {
			const end = new Date();
			const main = api.conversationId === loop.root().id;
			const span = spanId();

			loop.requesting.delete(api.conversationId);

			if (main) {
				loop.turn = span;
				replied(message, end);
			} else loop.sideTurns.set(api.conversationId, span);

			await traceTurn(loop, span, message, api.conversationId, end);

			if (!main) return;

			if (loop.postRun === null) compaction.replied(message);
			else spentOn(loop.postRun, message);
		},
	});

/** Opens the main loop, adding the cleanup of each part to `opened` as it opens, so a failure part way closes what had opened. */
const openSteps = async (options: MainLoopOptions, opened: Step[]): Promise<MainLoop> => {
	const { runtime } = options;
	const facts = openFacts(options.player, options.milestones ?? [], options.team);
	const env = await openMainEnv(options, (restart) => void deliver(loop, { kind: "env-restarted", restart }));

	opened.push({ name: "environment", run: env.cleanup });
	/** How many inputs wait in the main conversation's inbox, which pi-durable's inbox document holds. */
	let queued = 0;

	/** A nudge goes in at a stop unless a message is already on its way to start the next turn, or no time is left. */
	const stops = openStops(
		(nudge) => {
			const leftMs = options.leftMs();

			if (inbox.submitting() || queued > 0 || leftMs <= 0) return false;
			void deliver(loop, { kind: "nudge", nudge, leftMs });

			return true;
		},
		{ activity: options.activity, pacing: options.nudgePacing },
	);

	const loop: LoopContext = {
		options,
		harness: () => harness,
		root: () => root,
		turn: null,
		sideTurns: new Map(),
		requesting: new Map(),
		subagents: openSubagents(),
		stops,
		states: openStateDumps(runtime, facts, options.stateDump === true, { playedMs: () => options.playedMs(0), leftMs: options.leftMs }),
		open: true,
		postRun: null,
		submit: (event) => inbox.submit(event),
		currentEnv: env.current,
	};

	const inbox = openInbox(loop, facts);

	opened.push({ name: "stops", run: stops.stop });
	stops.paused(runtime.pause.paused());
	const unlistenPause = runtime.pause.listen(stops.paused);

	opened.push({ name: "pause watch", run: unlistenPause });
	runtime.executions.listen(stops.executions);
	opened.push({ name: "execution watch", run: () => runtime.executions.listen(null) });
	runtime.heartbeats.listen({ fired: (beat) => void deliver(loop, { kind: "heartbeat", beat }), pending: stops.heartbeats });
	opened.push({ name: "heartbeat watch", run: () => runtime.heartbeats.listen(null) });
	const bash = openBashTool(loop);
	const mainModel = options.models.getModel(options.model.provider, options.model.modelId);

	if (mainModel === undefined) throw new Error(`the main loop's model ${options.model.provider}/${options.model.modelId} is not among the models`);
	const sent = windowImagesIn(options.requestBytes ?? Infinity);
	const compaction = openCompaction(loop, mainModel, sent);
	const tools = [...fileTools(loop, mainModel.input.includes("image")), bash.tool];
	const answerTool = forkAnswerTool(loop);
	const mainTools = [...tools, ...compaction.tools, openTaskTool(loop, tools), ...(options.act === undefined ? [] : [openActTool(loop, options.act)])];
	const carry = openCarry(() => root, runtime.layout.carry);
	let lastTurnAt: Date | null = null;

	const replied = (message: AssistantMessage, end: Date): void => {
		carry.replied(end);

		if (loop.postRun !== null) return;
		lastTurnAt = end;

		if (!failed(message)) stops.replied(message.content.some((block) => block.type === "toolCall"));
	};

	const registry = createRegistry();

	registry.install(defineExtension({ name: "programming-agent", tools: [...mainTools, answerTool], hooks: [toolPolicyHook(loop), generationHook(loop, compaction, sent, replied)] }));

	for (const extension of compaction.extensions) registry.install(extension);

	const harness = await Harness.open(
		options.storage,
		{
			models: compaction.models,
			registry,
			settings: { compaction: compaction.settings, steeringMode: "all", followUpMode: "all" },
			env: ({ conversationId }): SandboxEnv | Promise<SandboxEnv> | undefined => (conversationId === root.id ? env.current() : subagentEnv(loop.subagents, conversationId)),
		},
		context,
	);

	opened.push({ name: "harness", run: () => harness.close(context) });
	const root = await harness.root(context, { agent: { model: options.model, thinkingLevel: options.effort ?? "medium", instructions: options.instructions, tools: mainTools } });

	await applyToolPolicy(root, options.disabled);
	const view = await root.viewState(context);
	let releaseTurn: (() => void) | null = null;

	/** A turn runs while the conversation is busy, which is while pi-durable's live document holds a run. */
	const unwatch = view.subscribe((value) => {
		const busy = value.docs["pi.live"]?.run !== undefined;

		const items = value.docs["pi.inbox"]?.items;

		queued = Array.isArray(items) ? items.length : 0;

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
	listenForks(loop, [...tools, answerTool]);
	opened.push({ name: "fork intake", run: () => runtime.forks.listen(null) });
	const intake = await openGameIntake(loop, facts, inbox.deliverNote);

	/** Stops the intake of events, deaths and forks, and the nudges at stops. */
	const stopIntake = (): void => {
		inbox.end();
		stops.stop();
		runtime.executions.listen(null);
		runtime.heartbeats.listen(null);
		intake.stop();
		runtime.forks.listen(null);
	};

	const { subagents } = loop;

	return {
		deliver: (event) => deliver(loop, event),
		lastTurnAt: () => lastTurnAt,
		nudges: stops.sent,
		stoppedMs: stops.stoppedMs,
		postRun: async (limits, signal) => {
			stopIntake();
			await postRunTurn(loop, limits, signal);
		},
		stop: once(() => {
			loop.open = false;
			inbox.close();
			unlistenPause();
			stopIntake();

			return runSteps([
				{ name: "chat intake", run: () => intake.done },
				{ name: "conversation", run: () => aborting(loop, root) },
				{ name: "turn watch", run: stopWatch },
				{ name: "bash commands", run: () => bash.commands.stop() },
				{ name: "environment", run: env.cleanup },
				{
					name: "forks",
					run: async () => {
						await Promise.all([...subagents.forkConversations].map((fork) => aborting(loop, fork)));
						await Promise.all(subagents.activeForks);
					},
				},
				{
					name: "subagents",
					run: async () => {
						await Promise.all([...subagents.tasks.values()].map((child) => aborting(loop, child.conversation)));
						await Promise.all([...subagents.tasks.values()].map((child) => child.turn));
					},
				},
				{
					name: "conversation export",
					run: async () => {
						const view = await root.context(context);

						writeFileSync(runtime.layout.conversation, `${view.entries.flatMap((entry) => (entry.model ?? []).flatMap(exportLines)).join("\n")}\n`, { mode: 0o600 });
					},
				},
				{ name: "carry export", run: carry.last },
				{ name: "harness", run: () => harness.close(context) },
			]);
		}),
	};
};
