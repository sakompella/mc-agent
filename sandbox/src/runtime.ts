import { appendFileSync, chmodSync, copyFileSync, cpSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";
import { Result, TaggedError } from "better-result";
import type { Clock } from "./bridge/clock.ts";
import type { RateLimitPolicy } from "./models/rate-limit.ts";
import type { GamePortV2 } from "./bridge/port.ts";
import { Value } from "typebox/value";
import { AiConfig, aiLimits, configuredAiOptions } from "./ai-config.ts";
import { type AiOptions, createAi } from "./ai.ts";
import { startBroker } from "./broker.ts";
import type { EventStream } from "./events.ts";
import { createForks, type Forks } from "./fork.ts";
import { createImages, KEPT_DEATH_FRAMES } from "./images.ts";
import type { Image, ImageRead } from "./workspace-image.ts";
import type { ModelImage } from "../../mcsdk/src/ai.ts";
import { Game } from "./game.ts";
import { type BlobRef, type Programs, startPrograms } from "./jobs.ts";
import { type BadSpec, brokerSocketAt, type Container, type ExecutionToken, executionToken, hostPath, type ImageRef, launch, type Refused, type SandboxSpec, unshare, workspaceUnder } from "./launcher.ts";
import { codeRevision, hostVersions, type Manifest, type RunAbout, sdkVersion, TRACE_SCHEMA, writeManifest } from "./manifest.ts";
import { LOG_LIMITS, type ActionOutcome, type Refusal, type RuntimeRequest, type RuntimeResults } from "./protocol.ts";
import { type PauseEffects, runRateLimits } from "./rate-limits.ts";
import { type Repl, startRepl } from "./repl.ts";
import type { Death } from "./respawn.ts";
import { type Json, openTraceFile, spanId, type Trace, type TraceLine } from "./trace.ts";

/** The SDK's own directory, copied into each run. */
const SDK_SOURCE = resolve(import.meta.dir, "..", "..", "mcsdk");

/** The sandbox package, whose `node_modules` holds `tsc` and the bun types it emits the SDK's declarations against. */
const PACKAGE = resolve(import.meta.dir, "..");

const TSC = join(PACKAGE, "node_modules", ".bin", "tsc");

const COPY_TREE = resolve(import.meta.dir, "copy-tree.ts");

const WORKSPACE_IMAGE = resolve(import.meta.dir, "workspace-image.ts");

/**
 * One run's directory, below the runs root: the workspace (the only part mounted read-write), the control area (the broker's sockets and the trace, never mounted)
 * and the agent records: the manifest, the SDK the run used and its documentation (each mounted read-only), a record per job, blobs named by their sha256,
 * the PaperCut log, the main loop's session store and its text export, the rate-limit pause lines the evaluator follows, and the workspace as the run left it.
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
		docs: join(records, "docs"),
		jobs: join(records, "jobs"),
		bash: join(records, "bash"),
		blobs: join(records, "blobs"),
		papercuts: join(records, "papercut.jsonl"),
		session: join(records, "session.sqlite"),
		conversation: join(records, "conversation.txt"),
		rateLimits: join(records, "rate-limits.jsonl"),
		savedWorkspace: join(records, "workspace"),
		socket: join(dir, "control", "broker.sock"),
		runtimeSocket: join(dir, "control", "runtime.sock"),
		trace: join(dir, "control", "trace.jsonl"),
	};
};

export type RunLayout = ReturnType<typeof runLayout>;

/** A local time stamp and a word, as run ids are elsewhere (`docs/LOGS.md`): `YYYYMMDD-HHMMSS-program` or `YYYYMMDD-HHMMSS-agent`. */
export const newRunId = (at: Date, word: "program" | "agent"): string => {
	const pad = (n: number) => String(n).padStart(2, "0");

	return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}-${word}`;
};

/** Makes a tree readable by every user, since the container user is a subordinate uid. */
const openToAll = (path: string): void => {
	const directory = statSync(path).isDirectory();

	chmodSync(path, directory ? 0o755 : 0o644);

	if (directory) for (const entry of readdirSync(path)) openToAll(join(path, entry));
};

/** Copies the SDK's package file, readme and sources. */
const copySdk = (to: string): void => {
	cpSync(SDK_SOURCE, to, { recursive: true, filter: (from) => !from.includes("node_modules") });
	openToAll(to);
};

/** The SDK's documentation, generated from its source: its readme, and the declarations of its public surface with their doc comments, which `tsc` emits from `src/index.ts`. */
const writeDocs = (to: string): void => {
	mkdirSync(to);
	copyFileSync(join(SDK_SOURCE, "README.md"), join(to, "README.md"));
	const emitted = Bun.spawnSync([TSC, "--ignoreConfig", "--declaration", "--emitDeclarationOnly", "--skipLibCheck", "--target", "esnext", "--module", "preserve", "--moduleResolution", "bundler", "--allowImportingTsExtensions", "--rewriteRelativeImportExtensions", "--types", "bun", "--outDir", join(to, "api"), join(SDK_SOURCE, "src", "index.ts")], { cwd: PACKAGE, stdout: "pipe", stderr: "pipe" });

	if (!emitted.success) throw new Error(`tsc could not emit the SDK's declarations: ${emitted.stdout.toString()}${emitted.stderr.toString()}`);
	openToAll(to);
};

export class RuntimeFailed extends TaggedError("RuntimeFailed")<{ message: string }> {}

/** Starts one sandbox container. The runtime's is the launcher's `launch` with output piped; a test may run the same commands another way. */
export type Launch = (spec: SandboxSpec) => Promise<Result<Container<"pipe">, Refused>>;

/** What the REPL and the jobs share: the broker's runtime socket, the container launch and the run's records. */
export type Host = {
	readonly run: string;
	readonly layout: RunLayout;
	/** A new execution and the token its process binds its broker connection with. `parent` is the span of the tool call that started it, if any. */
	register(parent: string | null): Promise<Result<{ execution: string; token: ExecutionToken }, RuntimeFailed>>;
	/** Ends an execution: its control, if it held it, is revoked, and its connections are refused and closed. Resolves with what its paid model calls cost, in US dollars, once they settled; 0 for an execution that had ended. */
	end(execution: string): Promise<number>;
	/** Ends an execution, as `end` does, unless a request of it is being answered. Resolves with whether it ended. */
	endIdle(execution: string): Promise<boolean>;
	/** Gives control to `execution`. A job that held it is preempted. */
	takeControl(execution: string): Promise<Result<void, RuntimeFailed>>;
	/** Takes control from `execution` if it holds it: the fence moves, so none of its input in flight applies, and its keys are released. */
	revoke(execution: string): Promise<void>;
	/** Starts a container running `command` as the execution `token` binds, or, for the REPL, whose evaluations each bring their own, as none. */
	start(token: ExecutionToken | null, command: string[], interactive: boolean): Promise<Result<Container<"pipe">, Refused | BadSpec>>;
	/** Stores `text` once under its sha256 in the records. */
	blob(text: string): BlobRef;
	/** The log lines an execution sent, as the trace has them. */
	logOf(execution: string): TraceLine[];
};

/** Runs a command as root of the containers' user namespace, where the workspace's files belong to the runtime: the launcher's `unshare`; a test may run it directly. */
export type Unshare = (command: readonly string[]) => Promise<Result<string, Refused>>;

/**
 * `aiConfig` is the host-side model table of `--ai-config`, unparsed; without it AI calls are refused. Its route credentials come from `env`.
 * `about` is what the manifest says of the run that the runtime cannot find out itself.
 * `rateLimitPolicy` bounds the waits of the run's rate-limit pause, and `onRateLimit` hears when the pause has held input back, when it ended and when it was given up on.
 * `autoRespawn` (default on) has the broker press respawn shortly after each death; off, agent code presses it itself.
 */
export type RuntimeOptions = { runsRoot: string; run: string; image: ImageRef; port: GamePortV2; clock: Clock; about: RunAbout; aiConfig?: unknown; env?: NodeJS.ProcessEnv; launch?: Launch; unshare?: Unshare; rateLimitPolicy?: RateLimitPolicy; onRateLimit?: Partial<Record<keyof PauseEffects, () => void>>; autoRespawn?: boolean };

/** A PaperCut report (#75): friction the agent met in the SDK or the harness, what it expected and what happened. */
export type PaperCut = { summary: string; expected: string; happened: string; reproduce: string | null };

/** Where a PaperCut report came from: the execution that filed it (none for the main loop), the report's own span and the span it hangs under. */
export type PaperCutStamp = { execution: string | null; span: string; parent: string | null };

/** The runtime of one run: the REPL and the jobs, run in sandbox containers through one broker, and what the main loop needs beside them. */
export type Runtime = {
	readonly layout: RunLayout;
	readonly forks: Forks;
	forkAnswer(fork: string, answer: Extract<RuntimeRequest, { kind: "fork.answer" }>["answer"]): Promise<void>;
	readonly repl: Repl;
	createForkRepl(): Repl;
	readonly program: Programs;
	/** The run's event journal, as the broker keeps it. */
	readonly events: Pick<EventStream, "read">;
	/** Hears each death once the broker handled it: its kept frame and the respawn press. One listener at a time; null stops it. The newest `KEPT_DEATH_FRAMES` deaths handled while none listens wait for the next. */
	readonly deaths: { listen(hear: ((death: Death) => void) | null): void };
	/** The run's model table, for the main loop's own model; null without an AI configuration. */
	readonly ai: Pick<AiOptions, "aliases" | "models"> | null;
	/** A recent frame or a workspace image, as a model takes it, saved as a blob; or why it was refused. */
	image(ref: ModelImage): Promise<Result<Image & { blob: string }, Refusal>>;
	/** Sends one chat message as the player, outside the ownership of control, since chat holds no key. */
	say(text: string, parent: string | null): Promise<Result<ActionOutcome, RuntimeFailed>>;
	/** Writes a span or event of the main loop into the run's trace, through the broker. */
	trace(line: Extract<RuntimeRequest, { kind: "trace.write" }>["line"]): Promise<void>;
	/** Appends a report, stamped with the run, the SDK version and the program revision, to the PaperCut log, which nothing in the sandbox can read. */
	papercut(report: PaperCut, stamp: PaperCutStamp): Promise<void>;
	/** Ends the jobs and the REPL, keeps a copy of the workspace in the records, stops the broker and finishes the manifest with `outcome`. */
	stop(outcome?: Json): Promise<void>;
};

/** One request on the runtime socket. */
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

/**
 * Starts a run: makes its directory and writes its manifest, takes the game's control session, starts the broker, and gives back the REPL and the jobs.
 * Nothing holds control until the runtime grants it: `program.run` takes it by default, `repl.eval` when asked.
 */
export const startRuntime = async (options: RuntimeOptions): Promise<Result<Runtime, RuntimeFailed>> => {
	const layout = runLayout(options.runsRoot, options.run);
	const fail = (message: string) => Result.err(new RuntimeFailed({ message }));

	const made = Result.try(() => {
		for (const dir of [layout.dir, layout.workspace, layout.control, layout.records, layout.jobs, layout.blobs]) mkdirSync(dir, { mode: 0o700 });
		copySdk(layout.sdk);
		writeDocs(layout.docs);
	});

	if (made.isErr()) return fail(`cannot make the run directory ${layout.dir}: ${String(made.error)}`);
	const { aiConfig, about, autoRespawn = true } = options;
	const config = aiConfig === undefined ? undefined : Value.Check(AiConfig, aiConfig) ? aiConfig : null;

	let manifest: Manifest = {
		run: options.run,
		traceSchema: TRACE_SCHEMA,
		status: "running",
		startedAt: new Date().toISOString(),
		endedAt: null,
		harness: about.harness,
		code: codeRevision(),
		versions: hostVersions(options.image),
		world: { seed: null, scene: null, snapshot: null },
		set: about.set,
		switches: { heightGrid: false, crosshair: false, entities: false, pngLevel: null, autoRespawn },
		models: config?.aliases ?? {},
		mainModel: about.mainModel,
		limits: { ...aiLimits(config ?? undefined), ...LOG_LIMITS, timeCapS: about.timeCapS },
		objective: about.objective,
		outcome: null,
	};

	const finish = (outcome: Json): void => {
		manifest = { ...manifest, status: "finished", endedAt: new Date().toISOString(), outcome };
		writeManifest(layout.manifest, manifest);
	};

	writeManifest(layout.manifest, manifest);

	const failed = (message: string) => {
		finish({ failed: message });

		return fail(message);
	};

	const trace = openTraceFile(layout.trace, layout.workspace);

	if (trace.isErr()) return failed(trace.error.message);

	let paused = false;

	const rateLimits = runRateLimits(
		layout.rateLimits,
		{
			pause: async () => {
				paused = true;
				const at = new Date().toISOString();
				const answered = await ask<"control.pause">({ kind: "control.pause" });

				if (answered.isErr()) return false;

				if (answered.value.held !== null) programs.controlMoved(answered.value.held, null, at);
				options.onRateLimit?.pause?.();

				return true;
			},
			resume: async () => {
				paused = false;
				const at = new Date().toISOString();
				const answered = await ask<"control.resume">({ kind: "control.resume" });

				if (answered.isOk() && answered.value.held !== null) programs.controlMoved(null, answered.value.held, at);
				options.onRateLimit?.resume?.();
			},
			giveUp: () => options.onRateLimit?.giveUp?.(),
		},
		options.rateLimitPolicy,
	);

	const aiOptions = Result.try(() => {
		if (config === null) throw new Error("invalid AI config");

		return config === undefined ? null : configuredAiOptions(config, layout.records, rateLimits.fetchAs, options.env);
	});

	if (aiOptions.isErr()) {
		trace.value.close();

		return failed("the AI configuration or route credentials are invalid");
	}

	const game = new Game(options.port, options.clock);
	const started = await game.start();

	if (started.isErr()) {
		trace.value.close();

		return failed(`the game's control session: ${started.error.message}`);
	}

	const logs = new Map<string, TraceLine[]>();

	const traceKeepingLogs: Trace = {
		write: (line) => {
			const written = trace.value.write(line);

			if (written.isOk() && line.kind === "log" && line.execution !== null) {
				const lines = logs.get(line.execution);

				if (lines === undefined) logs.set(line.execution, [line]);
				else lines.push(line);
			}

			return written;
		},
	};

	const launchContainer: Launch = options.launch ?? ((spec) => launch(spec, "pipe"));
	const unshareCommand: Unshare = options.unshare ?? ((command) => unshare(command));

	// SAFETY: workspace-image.ts prints one ImageRead as JSON.
	const images = createImages(async (path) => (await unshareCommand([process.execPath, WORKSPACE_IMAGE, layout.workspace, path])).andThen((text) => Result.try(() => JSON.parse(text) as ImageRead)).unwrapOr<ImageRead>({ ok: false, reason: "unreadable" }));
	const forks = createForks();
	let hearDeath: ((death: Death) => void) | null = null;
	let unheard: Death[] = [];

	const onDeath = (death: Death): void => {
		if (hearDeath === null) unheard = [...unheard, death].slice(-KEPT_DEATH_FRAMES);
		else hearDeath(death);
	};

	const broker = await startBroker({ forks, images, deaths: { autoRespawn, onDeath }, ai: aiOptions.value === null ? undefined : createAi({ ...aiOptions.value, images }), run: options.run, socketPath: layout.socket, runtimeSocketPath: layout.runtimeSocket, trace: traceKeepingLogs, game });

	if (broker.isErr()) {
		await game.close();
		trace.value.close();

		return failed(broker.error.message);
	}

	let asked = 0;
	const id = (): string => `rt${++asked}`;
	// SAFETY: adding the id to a request of kind K without its id gives back a request of kind K; the spread of a union loses that pairing.
	const ask = <K extends RuntimeRequest["kind"]>(request: Omit<Extract<RuntimeRequest, { kind: K }>, "id">) => askRuntime<K>(layout.runtimeSocket, { id: id(), ...request } as Extract<RuntimeRequest, { kind: K }>);

	const host: Host = {
		run: options.run,
		layout,
		register: async (parent) => (await ask<"execution.register">({ kind: "execution.register", parent })).andThen(({ execution, token }) => executionToken(token).map((parsed) => ({ execution, token: parsed })).mapError((error) => new RuntimeFailed({ message: error.message }))),
		end: async (execution) => (await ask<"execution.end">({ kind: "execution.end", execution })).map(({ spendUsd }) => spendUsd).unwrapOr(0),
		endIdle: async (execution) => (await ask<"execution.endIdle">({ kind: "execution.endIdle", execution })).map(({ ended }) => ended).unwrapOr(false),
		takeControl: async (execution) => {
			const at = new Date().toISOString();

			return (await ask<"control.grant">({ kind: "control.grant", execution })).map(({ previous }) => {
				programs.controlMoved(previous, execution, at);

				if (paused) programs.controlMoved(execution, null, at);
			});
		},
		revoke: async (execution) => {
			const at = new Date().toISOString();
			const revoked = await ask<"control.revoke">({ kind: "control.revoke", execution });

			if (revoked.isOk() && revoked.value.revoked) programs.controlMoved(execution, null, at);
		},
		start: async (token, command, interactive) => {
			const spec = workspaceUnder(options.runsRoot, layout.workspace).andThen((workspace) =>
				hostPath(layout.docs).andThen((docs) => hostPath(layout.sdk).andThen((sdk) => brokerSocketAt(layout.socket).map((brokerSocket) => ({ workspace, docs, sdk, brokerSocket, executionToken: token, interactive, image: options.image, command })))),
			);

			return spec.isErr() ? Result.err(spec.error) : launchContainer(spec.value);
		},
		blob: (text) => {
			const sha256 = new Bun.CryptoHasher("sha256").update(text).digest("hex");

			writeFileSync(join(layout.blobs, sha256), text, { flag: "w", mode: 0o600 });

			return { sha256, bytes: Buffer.byteLength(text) };
		},
		logOf: (execution) => [...(logs.get(execution) ?? [])],
	};

	const programs = startPrograms(host);
	const repl = startRepl(host);

	const writeTrace: Runtime["trace"] = async (line) => {
		const written = await ask<"trace.write">({ kind: "trace.write", line });

		if (written.isErr()) console.error(`runtime: ${written.error.message}`);
	};

	/** Copies the workspace into the records once nothing runs in it, as the runtime's user, through the containers' user namespace. */
	const saveWorkspace = async (): Promise<void> => {
		const at = new Date().toISOString();
		const copied = await unshareCommand([process.execPath, COPY_TREE, layout.workspace, layout.savedWorkspace]);
		const skipped = copied.andThen((text) => Result.try(() => JSON.parse(text)));

		await writeTrace({ execution: null, span: spanId(), parent: null, kind: "event", name: "workspace.saved", start: at, end: new Date().toISOString(), status: skipped.isOk() ? "ok" : "error", attrs: skipped.isOk() ? { skipped: skipped.value } : { error: skipped.error.message } });
	};

	return Result.ok({
		layout,
		forks,
		forkAnswer: async (fork, answer) => { await ask<"fork.answer">({ kind: "fork.answer", fork, answer }); },
		repl,
		createForkRepl: () => startRepl({ ...host, takeControl: async () => Result.err(new RuntimeFailed({ message: "forks cannot take control" })) }),
		program: programs,
		events: game.events,
		deaths: {
			listen: (hear) => {
				hearDeath = hear;

				if (hear === null) return;

				for (const death of unheard) hear(death);
				unheard = [];
			},
		},
		ai: aiOptions.value,
		image: async (ref) => (await images.resolve(ref)).map((image) => ({ ...image, blob: host.blob(image.data).sha256 })),
		say: (text, parent) => ask<"say">({ kind: "say", text, parent }),
		trace: writeTrace,
		papercut: async (report, stamp) => {
			const at = new Date().toISOString();
			const program = stamp.execution === null ? null : (programs.status(stamp.execution)?.record.sourceHash ?? null);
			const line = { run: options.run, ...stamp, program, sdk: sdkVersion(), at, ...report };

			appendFileSync(layout.papercuts, `${JSON.stringify(line)}\n`, { mode: 0o600 });
			await writeTrace({ ...stamp, kind: "papercut", name: "papercut", start: at, end: at, status: "ok", attrs: { summary: report.summary, program, sdk: line.sdk } });
		},
		stop: async (outcome = null) => {
			await Promise.all([programs.stop(), repl.stop()]);
			await saveWorkspace();
			await broker.value.stop();
			trace.value.close();
			finish(outcome);
		},
	});
};
