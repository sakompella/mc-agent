import { chmodSync, cpSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";
import { Result, TaggedError } from "better-result";
import type { Clock } from "../../agent-ts/src/clock.ts";
import type { GamePortV2 } from "../../agent-ts/src/port.ts";
import { Value } from "typebox/value";
import { AiConfig, configuredAiOptions } from "./ai-config.ts";
import { createAi } from "./ai.ts";
import { startBroker } from "./broker.ts";
import { Game } from "./game.ts";
import { type BlobRef, type Programs, startPrograms } from "./jobs.ts";
import { type BadSpec, brokerSocketAt, type Container, type ExecutionToken, executionToken, hostPath, type ImageRef, launch, type Refused, type SandboxSpec, workspaceUnder } from "./launcher.ts";
import type { RuntimeRequest, RuntimeResults } from "./protocol.ts";
import { type Repl, startRepl } from "./repl.ts";
import { openTraceFile, readTraceFile, type TraceLine } from "./trace.ts";

/** The SDK's own directory, copied into each run. */
const SDK_SOURCE = resolve(import.meta.dir, "..", "..", "mcsdk");

/**
 * One run's directory, below the runs root: the workspace (the only part mounted read-write), the control area (the broker's sockets and the trace, never mounted)
 * and the agent records: the SDK the run used (mounted read-only as the SDK and its documentation), a record per job, and blobs named by their sha256.
 */
export const runLayout = (runsRoot: string, run: string) => {
	const dir = join(runsRoot, run);
	const records = join(dir, "records");

	return {
		dir,
		workspace: join(dir, "workspace"),
		control: join(dir, "control"),
		records,
		sdk: join(records, "sdk"),
		jobs: join(records, "jobs"),
		blobs: join(records, "blobs"),
		socket: join(dir, "control", "broker.sock"),
		runtimeSocket: join(dir, "control", "runtime.sock"),
		trace: join(dir, "control", "trace.jsonl"),
	};
};

export type RunLayout = ReturnType<typeof runLayout>;

/** A local time stamp and a word, as run ids are elsewhere (`docs/LOGS.md`): `YYYYMMDD-HHMMSS-program`. */
export const newRunId = (at: Date): string => {
	const pad = (n: number) => String(n).padStart(2, "0");

	return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}-program`;
};

/** Copies the SDK's package file, readme and sources, readable by every user, since the container user is a subordinate uid. */
const copySdk = (to: string): void => {
	cpSync(SDK_SOURCE, to, { recursive: true, filter: (from) => !from.includes("node_modules") });

	const open = (path: string): void => {
		const directory = statSync(path).isDirectory();

		chmodSync(path, directory ? 0o755 : 0o644);

		if (directory) for (const entry of readdirSync(path)) open(join(path, entry));
	};

	open(to);
};

export class RuntimeFailed extends TaggedError("RuntimeFailed")<{ message: string }> {}

/** Starts one sandbox container. The runtime's is the launcher's `launch` with output piped; a test may run the same commands another way. */
export type Launch = (spec: SandboxSpec) => Promise<Result<Container<"pipe">, Refused>>;

/** What the REPL and the jobs share: the broker's runtime socket, the container launch and the run's records. */
export type Host = {
	readonly run: string;
	readonly layout: RunLayout;
	/** A new execution and the token its process binds its broker connection with. */
	register(): Promise<Result<{ execution: string; token: ExecutionToken }, RuntimeFailed>>;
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
	/** The log lines an execution sent, from the trace. */
	logOf(execution: string): TraceLine[];
};

/** `aiConfig` is the host-side model table of `--ai-config`, unparsed; without it AI calls are refused. Its route credentials come from `env`. */
export type RuntimeOptions = { runsRoot: string; run: string; image: ImageRef; port: GamePortV2; clock: Clock; aiConfig?: unknown; env?: NodeJS.ProcessEnv; launch?: Launch };

/** The runtime of one run: the REPL and the jobs, run in sandbox containers through one broker. */
export type Runtime = { readonly layout: RunLayout; readonly repl: Repl; readonly program: Programs; stop(): Promise<void> };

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
 * Starts a run: makes its directory, takes the game's control session, starts the broker, and gives back the REPL and the jobs.
 * Nothing holds control until the runtime grants it: `program.run` takes it by default, `repl.eval` when asked.
 */
export const startRuntime = async (options: RuntimeOptions): Promise<Result<Runtime, RuntimeFailed>> => {
	const layout = runLayout(options.runsRoot, options.run);
	const fail = (message: string) => Result.err(new RuntimeFailed({ message }));

	const made = Result.try(() => {
		for (const dir of [layout.dir, layout.workspace, layout.control, layout.records, layout.jobs, layout.blobs]) mkdirSync(dir, { mode: 0o700 });
		copySdk(layout.sdk);
	});

	if (made.isErr()) return fail(`cannot make the run directory ${layout.dir}: ${String(made.error)}`);
	const trace = openTraceFile(layout.trace, layout.workspace);

	if (trace.isErr()) return fail(trace.error.message);
	const { aiConfig } = options;

	const ai = Result.try(() => {
		if (aiConfig === undefined) return undefined;

		if (!Value.Check(AiConfig, aiConfig)) throw new Error("invalid AI config");

		return createAi(configuredAiOptions(aiConfig, layout.records, options.env));
	});

	if (ai.isErr()) {
		trace.value.close();

		return fail("the AI configuration or route credentials are invalid");
	}

	const game = new Game(options.port, options.clock);
	const started = await game.start();

	if (started.isErr()) {
		trace.value.close();

		return fail(`the game's control session: ${started.error.message}`);
	}

	const broker = await startBroker({ ai: ai.value, run: options.run, socketPath: layout.socket, runtimeSocketPath: layout.runtimeSocket, trace: trace.value, game });

	if (broker.isErr()) {
		await game.close();
		trace.value.close();

		return fail(broker.error.message);
	}

	const launchContainer: Launch = options.launch ?? ((spec) => launch(spec, "pipe"));
	let asked = 0;
	const id = (): string => `rt${++asked}`;

	const host: Host = {
		run: options.run,
		layout,
		register: async () => (await askRuntime<"execution.register">(layout.runtimeSocket, { id: id(), kind: "execution.register" })).andThen(({ execution, token }) => executionToken(token).map((parsed) => ({ execution, token: parsed })).mapError((error) => new RuntimeFailed({ message: error.message }))),
		end: async (execution) => (await askRuntime<"execution.end">(layout.runtimeSocket, { id: id(), kind: "execution.end", execution })).map(({ spendUsd }) => spendUsd).unwrapOr(0),
		endIdle: async (execution) => (await askRuntime<"execution.endIdle">(layout.runtimeSocket, { id: id(), kind: "execution.endIdle", execution })).map(({ ended }) => ended).unwrapOr(false),
		takeControl: async (execution) => {
			const at = new Date().toISOString();

			return (await askRuntime<"control.grant">(layout.runtimeSocket, { id: id(), kind: "control.grant", execution })).map(({ previous }) => {
				programs.controlMoved(previous, execution, at);
			});
		},
		revoke: async (execution) => {
			const at = new Date().toISOString();
			const revoked = await askRuntime<"control.revoke">(layout.runtimeSocket, { id: id(), kind: "control.revoke", execution });

			if (revoked.isOk() && revoked.value.revoked) programs.controlMoved(execution, null, at);
		},
		start: async (token, command, interactive) => {
			const spec = workspaceUnder(options.runsRoot, layout.workspace).andThen((workspace) =>
				hostPath(layout.sdk).andThen((sdk) => brokerSocketAt(layout.socket).map((brokerSocket) => ({ workspace, docs: sdk, sdk, brokerSocket, executionToken: token, interactive, image: options.image, command }))),
			);

			return spec.isErr() ? Result.err(spec.error) : launchContainer(spec.value);
		},
		blob: (text) => {
			const sha256 = new Bun.CryptoHasher("sha256").update(text).digest("hex");

			writeFileSync(join(layout.blobs, sha256), text, { flag: "w", mode: 0o600 });

			return { sha256, bytes: Buffer.byteLength(text) };
		},
		logOf: (execution) => readTraceFile(layout.trace).filter((line) => line.execution === execution && line.kind === "log"),
	};

	const programs = startPrograms(host);
	const repl = startRepl(host);

	return Result.ok({
		layout,
		repl,
		program: programs,
		stop: async () => {
			await Promise.all([programs.stop(), repl.stop()]);
			await broker.value.stop();
			trace.value.close();
		},
	});
};
