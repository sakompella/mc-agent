import type { HelperRead, StateDump } from "../../mcsdk/src/public.ts";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";
import { Result, TaggedError } from "better-result";
import type { Clock } from "./bridge/clock.ts";
import type { RateLimitPolicy } from "./models/rate-limit.ts";
import type { GamePort } from "./bridge/port.ts";
import { type AiConfig, configuredAiOptions, isAiConfig } from "./ai-config.ts";
import { type AiOptions, createAi } from "./ai.ts";
import type { FrameSetting } from "./frame-format.ts";
import { createRunSpend, type RunSpend } from "./spend.ts";
import { writeBlob } from "./blobs.ts";
import { type Broker, startBroker } from "./broker.ts";
import { type EventStream, openEventLog } from "./events.ts";
import type { GridReach } from "./helper-reads.ts";
import { createForks, type Forks } from "./fork.ts";
import { createImages, KEPT_DEATH_FRAMES } from "./images.ts";
import { imageFree } from "./frames.ts";
import type { ImageRead } from "./workspace-image.ts";
import { Game } from "./game.ts";
import { checkoutImageInputs, staleImageRefusal } from "./image-inputs.ts";
import { type ImageInfo, inspectImage, type ImageRef, runLabel, unshare } from "./launcher.ts";
import type { Refused } from "./podman-host.ts";
import { type Manifest, type RunAbout, writeManifest } from "./manifest.ts";
import type { RuntimeRequest, RuntimeResults } from "./protocol.ts";
import { type RateLimits, runRateLimits } from "./rate-limits.ts";
import { openRunPause, type RunPause } from "./run-pause.ts";
import { type Heartbeats, openHeartbeats } from "./heartbeats.ts";
import type { NudgePacing } from "./stops.ts";
import type { RunLibrary } from "./run-library.ts";
import type { Team } from "./team.ts";
import { type HostLaunch, type HostRecord, processStart, writeHostRecord } from "./reconcile.ts";
import { runSteps, type StepFailure } from "./steps.ts";
import type { Death } from "./respawn.ts";
import { type Json, openTraceFile, spanId } from "./trace.ts";
import { papercutLog } from "./papercut-log.ts";
import { EVENT_LOG, makeRunDir, prepareWorkspace, startManifest } from "./run-start.ts";
import { type ControlLost, controlLostMessage, openInputHold, wireControlOutages } from "./runtime-pause.ts";
import { saveWorkspace, stopRun } from "./runtime-stop.ts";

const WORKSPACE_IMAGE = resolve(import.meta.dir, "workspace-image.ts");

/**
 * One run's directory, below the runs root: the workspace (the only part mounted read-write), the control area (the broker's sockets, the trace and the host record, never mounted)
 * and the agent records: the manifest, the SDK the run used (mounted read-only), a record per bash command, blobs named by their sha256,
 * the papercut log, the main loop's session store, its text export and the transcript a continuation carries (`carriedTranscript`), the pause lines the evaluator follows (rate-limit waits and control outages), the workspace as the run left it, and the run's library snapshot (mounted read-only) when it has one.
 */
export const runLayout = (runsRoot: string, run: string) => {
	const dir = join(runsRoot, run);
	const records = join(dir, "records");

	return {
		dir,
		workspace: join(dir, "workspace"),
		control: join(dir, "control"),
		records,
		manifest: join(records, "manifest.json"),
		sdk: join(records, "sdk"),
		libraries: join(records, "sdk-libraries"),
		bash: join(records, "bash"),
		blobs: join(records, "blobs"),
		papercuts: join(records, "papercut.jsonl"),
		session: join(records, "session.sqlite"),
		conversation: join(records, "conversation.txt"),
		carry: join(records, "carry.txt"),
		rateLimits: join(records, "rate-limits.jsonl"),
		savedWorkspace: join(records, "workspace"),
		runLibrary: join(records, "library"),
		socket: join(dir, "control", "broker.sock"),
		forkSocket: join(dir, "control", "fork.sock"),
		runtimeSocket: join(dir, "control", "runtime.sock"),
		trace: join(dir, "control", "trace.jsonl"),
		events: join(dir, "workspace", EVENT_LOG),
		host: join(dir, "control", "host.json"),
	};
};

export type RunLayout = ReturnType<typeof runLayout>;

/** A local time stamp and a word, as run ids are elsewhere (`docs/LOGS.md`): `YYYYMMDD-HHMMSS-program` or `YYYYMMDD-HHMMSS-agent`. */
export const newRunId = (at: Date, word: "program" | "agent"): string => {
	const pad = (n: number) => String(n).padStart(2, "0");

	return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}-${word}`;
};

export class RuntimeFailed extends TaggedError("RuntimeFailed")<{ message: string }> {}

/** Runs a command as root of the containers' user namespace, where the workspace's files belong to the runtime: the launcher's `unshare`; a test may run it directly. */
export type Unshare = (command: readonly string[]) => Promise<Result<string, Refused>>;

/** The id and inputs label of the image a reference names: the launcher's `inspectImage`; a test may answer it directly. */
export type InspectImage = (image: ImageRef) => Promise<Result<ImageInfo, Refused>>;

/**
 * `aiConfig` is the host-side model table of `--ai-config`, unparsed; without it AI calls are refused. Its route credentials come from `env`.
 * `about` is what the manifest says of the run that the runtime cannot find out itself.
 * `rateLimitPolicy` bounds the waits of the run's rate-limit pause, and `onRateLimitGiveUp` hears when the pause was given up on.
 * `knowledgeSeed` names a directory, an earlier workspace, whose `docs` and `code` folders fill the workspace's own, copied as root of the containers' user namespace; without it `docs` starts with the SDK's readme alone and `code` with the example programs.
 * `spendCapUsd` caps what all the run's model calls cost, in US dollars at list prices: main turns, summaries, forks and the SDK's; the run has no cap without it.
 * `reads` is the run's helper allow-list, none when absent (`DEFAULT_READS` is what a run spec supplies), recorded in the manifest and enforced by the broker.
 * `host` is what the host record keeps of how the run was launched, for `reconcile`; without it the record names no bridge.
 */
export type RuntimeOptions = {
	runsRoot: string;
	run: string;
	image: ImageRef;
	port: GamePort;
	clock: Clock;
	about: RunAbout;
	aiConfig?: unknown;
	env?: NodeJS.ProcessEnv;
	unshare?: Unshare;
	inspectImage?: InspectImage;
	rateLimitPolicy?: RateLimitPolicy;
	onRateLimitGiveUp?: () => void;
	knowledgeSeed?: string;
	/** A generated game wiki (`tools/src/wiki.ts`), a directory, copied into the workspace as `wiki`; its sha256 goes in the manifest's `knowledge.wikiSha256`. Not used with `carriedWorkspace`, which keeps whatever its `wiki` was. */
	wikiDirectory?: string;
	/** The library the run starts with (ADR-0050): the git repository `repo` at `ref`, exported into the records and mounted read-only at `/library`; the manifest records the commit. */
	library?: RunLibrary;
	reads?: readonly HelperRead[];
	/** How far the height grid reaches, recorded in the manifest's switches (`gridAhead`, `gridOwnColumn`); the default's when left out. */
	gridReach?: GridReach;
	spendCapUsd?: number;
	/** How long a `bash` call waits before it answers `running`, in milliseconds; `BASH_WAIT_MS` unless given. The run's HARNESS.md states it. */
	bashWaitMs?: number;
	/** Nudge pacing (`openStops`), off unless given; the run's HARNESS.md states it. */
	nudgePacing?: NudgePacing;
	/** Whether the main loop ends bash results, deaths and nudges with the state, recorded in the manifest's switches. */
	stateDump?: boolean;
	/** Whether the run's `/node_modules/mcsdk` has `bot`, on unless false, recorded in the manifest's switches. */
	porcelain?: boolean;
	/** Whether agent code and the run's models may get images, the game's frames among them, on unless false (`frames.ts`), recorded in the manifest's switches. */
	frames?: boolean;
	/** Whether the main loop has the `act` tool (`act.ts`), off unless true, recorded in the manifest's switches and stated in HARNESS.md. */
	act?: boolean;
	/** How long the mod keeps the control session without a renewal, the same value the run's bridge port was given, recorded in the manifest's limits; unset is the default. */
	controlLeaseMs?: number;
	/** The most time the run may go without the bridge's control session, over all its control outages, before it fails (`control-outage.ts`), recorded in the manifest's limits. Runs leave it unset, which is `CONTROL_OUTAGE_MS`; tests shorten it. */
	controlOutageMs?: number;
	/** The format of the images the run's models get (`frameFormatOf`); the main loop's is recorded in the manifest's switches. */
	frameFormat?: FrameSetting;
	host?: HostLaunch;
	/**
	 * The workspace of the run this one continues, copied whole as root of the containers' user namespace in place of a seed, its bash logs (`.bash`) and event log left out:
	 * the bash ids of the new run start again from 1. `knowledgeSeed` is not used with it.
	 */
	carriedWorkspace?: string;
	/** The team the run plays in: its roster is in the harness doc, and its shared folder is `/team` in the run's containers (`containerEnv`). */
	team?: Team;
};

/** The runtime of one run: its directory, the broker the sandbox's executions talk to, and what the main loop needs beside them. */
export type Runtime = {
	readonly layout: RunLayout;
	/** Resolves on permanent loss of the bridge session. It is not an action's uncertain receipt and cannot be retried. */
	readonly failure: Promise<RuntimeFailed>;
	readonly forks: Forks;
	readonly bashCalls: Broker["bashCalls"];
	recordForkParent(parent: string, fork: string): void;
	forkAnswer(fork: string, answer: Extract<RuntimeRequest, { kind: "fork.answer" }>["answer"]): Promise<void>;
	/** The run's event journal, as the broker keeps it. */
	readonly events: Pick<EventStream, "read">;
	/** The run's pause, for a rate limit or a control outage: paused once input is held back, until both are over. */
	readonly pause: RunPause;
	/** Hears each death once the broker handled it: its kept frame and the respawn press. One listener at a time; null stops it. The newest `KEPT_DEATH_FRAMES` deaths handled while none listens wait for the next. */
	readonly deaths: { listen(hear: ((death: Death) => void) | null): void };
	/** Hears how many programs are connected to the broker: at once, and again each time one connects or ends. One listener at a time; null stops it. */
	readonly executions: { listen(hear: ((live: number) => void) | null): void };
	/** The heartbeats the run's programs set: each firing, and how many one-shots are pending. They end when game input closes, and a continued run starts with none. */
	readonly heartbeats: Pick<Heartbeats, "listen">;
	/** What the newest frame shows a player, with the run's helper reads and the newest chat lines (`fairState`), and its text; null when the client has no frame or does not answer. */
	state(): Promise<StateDump | null>;
	/** The run's model table, for the main loop's own model; null without an AI configuration. */
	readonly ai: Pick<AiOptions, "aliases" | "models"> | null;
	/** What the run's model calls have cost, against its cap; `capped` resolves once the cap is reached. */
	readonly spend: RunSpend;
	/** Closes game input for the rest of the run, through the broker: the holder loses control, its keys are released, and every later game request is refused. Papercuts filed from then on are stamped `post-run`, and the pending heartbeats end. */
	closeGame(): Promise<void>;
	/** Writes a span or event of the main loop into the run's trace, through the broker. */
	trace(line: Extract<RuntimeRequest, { kind: "trace.write" }>["line"]): Promise<void>;
	/**
	 * Keeps a copy of the workspace in the records, stops the broker and finishes the manifest with `outcome` and the failed steps: `failures`, the caller's, and its own. Each step runs whatever became of the others.
	 * Answers every failure; a second call answers what the first did. Call it once nothing runs in the sandbox.
	 */
	stop(outcome?: Json, failures?: readonly StepFailure[]): Promise<StepFailure[]>;
};

const askRuntime = <K extends RuntimeRequest["kind"]>(socketPath: string, request: Extract<RuntimeRequest, { kind: K }>): Promise<Result<RuntimeResults[K], RuntimeFailed>> =>
	new Promise((answered) => {
		const socket = createConnection(socketPath);
		let text = "";

		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
		socket.on("error", (error) => answered(Result.err(new RuntimeFailed({ message: `runtime socket: ${String(error)}` }))));
		socket.on("data", (chunk: string) => {
			text += chunk;

			if (!text.includes("\n")) return;
			socket.end();
			const response = JSON.parse(text.slice(0, text.indexOf("\n")));

			answered(response.ok ? Result.ok(response.result) : Result.err(new RuntimeFailed({ message: `${request.kind}: ${response.error.message}` })));
		});
	});

/** The run's AI options, null without an AI configuration; an invalid configuration or route credentials are an error. With frames off its models refuse images. */
const runAiOptions = (options: RuntimeOptions, config: AiConfig | null | undefined, layout: RunLayout, fetchAs: RateLimits["fetchAs"], spend: RunSpend) =>
	Result.try(() => {
		if (config === null) throw new Error("invalid AI config");

		if (config === undefined) return null;
		const configured = configuredAiOptions(config, layout.records, fetchAs, options.env, undefined, spend, options.run);

		return options.frames === false ? { ...configured, models: imageFree(configured.models) } : configured;
	});

/**
 * Starts a run: makes its directory and writes its manifest, takes the game's control session and starts the broker.
 * Nothing holds control until an execution takes it with `control.take`.
 */
export const startRuntime = async (options: RuntimeOptions): Promise<Result<Runtime, RuntimeFailed>> => {
	const layout = runLayout(options.runsRoot, options.run);
	const fail = (message: string) => Result.err(new RuntimeFailed({ message }));
	const made = makeRunDir(options, layout);

	if (made.isErr()) return fail(made.error);
	let host: HostRecord = { ...(options.host ?? { bridge: null, liveevalSet: null }), pid: process.pid, pidStart: processStart(process.pid), containers: runLabel(layout.dir), controlSession: null };

	writeHostRecord(layout.host, host);
	const unshareCommand: Unshare = options.unshare ?? ((command) => unshare(command));
	const { aiConfig } = options;
	const config = aiConfig === undefined ? undefined : isAiConfig(aiConfig) ? aiConfig : null;
	const knowledge = await prepareWorkspace(options, layout, config?.aliases ?? {}, unshareCommand);

	if (knowledge.isErr()) return fail(knowledge.error);
	const inspected = await (options.inspectImage ?? ((image) => inspectImage(image)))(options.image);
	let manifest: Manifest = startManifest(options, config, inspected.isOk() ? inspected.value.id : null, made.value, knowledge.value);

	const finish = (outcome: Json, stopFailures: readonly StepFailure[] = []): void => {
		manifest = { ...manifest, status: "finished", endedAt: new Date().toISOString(), outcome, stopFailures };
		writeManifest(layout.manifest, manifest);
	};

	writeManifest(layout.manifest, manifest);

	const failed = (message: string) => {
		finish({ failed: message });

		return fail(message);
	};

	const stale = inspected.isOk() ? staleImageRefusal(options.image, inspected.value.inputs, checkoutImageInputs()) : null;

	if (stale !== null) return failed(stale);
	const trace = openTraceFile(layout.trace, layout.workspace);

	if (trace.isErr()) return failed(trace.error.message);

	let asked = 0;
	let stopping: Promise<StepFailure[]> | null = null;
	const id = (): string => `rt${++asked}`;

	// SAFETY: adding the id to a request of kind K without its id gives back a request of kind K; the spread of a union loses that pairing.
	/** Asks the broker on its runtime socket; refused until the broker listens. */
	const ask = <K extends RuntimeRequest["kind"]>(request: Omit<Extract<RuntimeRequest, { kind: K }>, "id">) =>
		askRuntime<K>(layout.runtimeSocket, { id: id(), ...request } as Extract<RuntimeRequest, { kind: K }>);

	const pause = openRunPause(options.clock);
	const heartbeats = openHeartbeats(options.clock, pause);

	const hold = openInputHold(
		pause,
		async () => (await ask<"control.pause">({ kind: "control.pause" })).isOk(),
		async () => void (await ask<"control.resume">({ kind: "control.resume" })),
	);

	const rateLimits = runRateLimits(
		layout.rateLimits,
		{
			pause: () => hold.hold("rate-limit"),
			resume: () => hold.release("rate-limit"),
			giveUp: () => options.onRateLimitGiveUp?.(),
		},
		options.rateLimitPolicy,
	);

	const spend = createRunSpend(options.spendCapUsd ?? Infinity);

	const aiOptions = runAiOptions(options, config, layout, rateLimits.fetchAs, spend);

	if (aiOptions.isErr()) {
		trace.value.close();

		return failed("the AI configuration or route credentials are invalid");
	}

	const eventLog = Result.try(() => openEventLog(layout.events));

	if (eventLog.isErr()) {
		trace.value.close();

		return failed(`cannot open the event log ${layout.events}: ${String(eventLog.error)}`);
	}

	/** The control outage the run gave up on, which fails it. */
	let controlLoss: ControlLost | null = null;
	let inputClosed = false;
	const failure = Promise.withResolvers<RuntimeFailed>();
	let stopped = false;
	const game = new Game(options.port, options.clock, eventLog.value.append, options.frames !== false);

	const recordControlSession = (): void => {
		host = { ...host, controlSession: game.controlSession };
		writeHostRecord(layout.host, host);
	};

	/** A time on the run's clock, which need not be the wall clock (the system clock counts from the process's start), as a UTC timestamp. */
	const utc = (at: number): string => new Date(Date.now() - options.clock.now() + at).toISOString();

	wireControlOutages({
		clock: options.clock,
		port: options.port,
		game,
		pauseLines: layout.rateLimits,
		hold,
		controlOutageMs: options.controlOutageMs,
		inputClosed: () => inputClosed,
		stopping: () => stopping !== null,
		stopped: () => stopped,
		retaken: recordControlSession,
		traceEvent: (name, at, status, attrs) => {
			const time = utc(at);
			trace.value.write({ run: options.run, execution: null, span: spanId(), parent: null, kind: "event", name, start: time, end: time, status, attrs });
		},
		utc,
		gaveUp: (loss) => {
			controlLoss = loss;
			failure.resolve(new RuntimeFailed({ message: controlLostMessage(loss) }));
		},
	});

	const started = await game.start();

	if (started.isErr()) {
		trace.value.close();
		eventLog.value.close();

		return failed(`the game's control session: ${started.error.message}`);
	}

	recordControlSession();

	// SAFETY: workspace-image.ts prints one ImageRead as JSON.
	const images = createImages(async (path) =>
		(await unshareCommand([process.execPath, WORKSPACE_IMAGE, layout.workspace, path]))
			.andThen((text) => Result.try(() => JSON.parse(text) as ImageRead))
			.unwrapOr<ImageRead>({ ok: false, reason: "unreadable" }),
	);

	const forks = createForks();
	let hearDeath: ((death: Death) => void) | null = null;
	let liveExecutions = 0;
	let hearExecutions: ((live: number) => void) | null = null;
	let unheard: Death[] = [];

	const onDeath = (death: Death): void => {
		if (hearDeath === null) unheard = [...unheard, death].slice(-KEPT_DEATH_FRAMES);
		else hearDeath(death);
	};

	const ai = aiOptions.value === null ? undefined : createAi({ ...aiOptions.value, images, spend, frames: options.frames !== false, frameFormat: options.frameFormat });

	const broker = await startBroker({
		reads: options.reads,
		forks,
		images,
		papercut: papercutLog(layout.papercuts, options.run),
		heartbeats,
		deaths: { onDeath },
		onExecutions: (live) => {
			liveExecutions = live;
			hearExecutions?.(live);
		},
		ai,
		blob: (text) => writeBlob(layout.blobs, text),
		run: options.run,
		socketPath: layout.socket,
		forkSocketPath: layout.forkSocket,
		runtimeSocketPath: layout.runtimeSocket,
		trace: trace.value,
		game,
	});

	if (broker.isErr()) {
		const closed = await runSteps([
			{ name: "game", run: () => game.close() },
			{ name: "trace", run: () => trace.value.close() },
			{ name: "event log", run: () => eventLog.value.close() },
		]);

		return failed([broker.error.message, ...closed.map(({ step, message }) => `${step}: ${message}`)].join("; "));
	}

	const writeTrace: Runtime["trace"] = async (line) => {
		const written = await ask<"trace.write">({ kind: "trace.write", line });

		if (written.isErr()) console.error(`runtime: ${written.error.message}`);
	};

	return Result.ok({
		layout,
		failure: failure.promise,
		forks,
		bashCalls: broker.value.bashCalls,
		recordForkParent: broker.value.recordForkParent,
		forkAnswer: async (fork, answer) => {
			await ask<"fork.answer">({ kind: "fork.answer", fork, answer });
		},
		events: game.events,
		pause,
		deaths: {
			listen: (hear) => {
				hearDeath = hear;

				if (hear === null) return;

				for (const death of unheard) hear(death);
				unheard = [];
			},
		},
		executions: {
			listen: (hear) => {
				hearExecutions = hear;
				hear?.(liveExecutions);
			},
		},
		heartbeats,
		state: () => game.state(options.reads ?? []),
		ai: aiOptions.value,
		spend,
		closeGame: async () => {
			const closed = await ask<"control.close">({ kind: "control.close" });

			if (closed.isErr()) throw closed.error;
			inputClosed = true;
			heartbeats.end();
		},
		trace: writeTrace,
		stop: (outcome = null, failures = []) =>
			(stopping ??= stopRun(
				{
					closing: [
						{ name: "heartbeats", run: heartbeats.end },
						{ name: "workspace copy", run: () => saveWorkspace(layout, unshareCommand, writeTrace) },
						{ name: "broker", run: broker.value.stop },
						{ name: "trace", run: () => trace.value.close() },
						{ name: "event log", run: () => eventLog.value.close() },
					],
					stopped: () => void (stopped = true),
					controlLoss: () => controlLoss,
					finish,
				},
				outcome,
				failures,
			)),
	});
};
