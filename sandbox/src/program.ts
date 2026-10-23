import { chmodSync, copyFileSync, cpSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";
import { Result, TaggedError } from "better-result";
import { Value } from "typebox/value";
import type { Clock } from "../../agent-ts/src/clock.ts";
import type { GamePortV2 } from "../../agent-ts/src/port.ts";
import { startBroker } from "./broker.ts";
import { Game } from "./game.ts";
import { brokerSocketAt, executionToken, hostPath, type ImageRef, launch, WORKSPACE_MOUNT, workspaceUnder } from "./launcher.ts";
import type { RuntimeRequest, RuntimeResults } from "./protocol.ts";
import { openTraceFile } from "./trace.ts";
import { AiConfig, configuredAiOptions } from "./ai-config.ts";
import { createAi } from "./ai.ts";

/** The SDK's own directory, copied into each run. */
const SDK_SOURCE = resolve(import.meta.dir, "..", "..", "mcsdk");

/**
 * One run's directory, below the runs root: the workspace (the only part mounted read-write), the control area (the broker's sockets and the trace, never mounted)
 * and the agent records, which keep the SDK the run used (mounted read-only as the SDK and its documentation).
 */
export const runLayout = (runsRoot: string, run: string) => {
	const dir = join(runsRoot, run);

	return { dir, workspace: join(dir, "workspace"), control: join(dir, "control"), records: join(dir, "records"), sdk: join(dir, "records", "sdk"), socket: join(dir, "control", "broker.sock"), runtimeSocket: join(dir, "control", "runtime.sock"), trace: join(dir, "control", "trace.jsonl") };
};

export type RunLayout = ReturnType<typeof runLayout>;

export class ProgramNotRun extends TaggedError("ProgramNotRun")<{ message: string }> {}

/** `stdio` is where the program's output goes; the rest of `env` and `stateRoot` are the launcher's, as in `launch`. */
export type ProgramRun = { runsRoot: string; run: string; program: string; image: ImageRef; port: GamePortV2; clock: Clock; stdio: "inherit" | "pipe"; aiConfig?: unknown; env?: NodeJS.ProcessEnv; stateRoot?: string };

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

/** One request on the runtime socket. */
const askRuntime = <K extends RuntimeRequest["kind"]>(socketPath: string, request: Extract<RuntimeRequest, { kind: K }>): Promise<Result<RuntimeResults[K], ProgramNotRun>> =>
	new Promise((answered) => {
		const socket = createConnection(socketPath);
		let text = "";

		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
		socket.on("error", (error) => answered(Result.err(new ProgramNotRun({ message: `runtime socket: ${String(error)}` }))));
		socket.on("data", (chunk: string) => {
			text += chunk;

			if (!text.includes("\n")) return;
			socket.end();
			const response = JSON.parse(text.slice(0, text.indexOf("\n")));

			answered(response.ok ? Result.ok(response.result) : Result.err(new ProgramNotRun({ message: `${request.kind}: ${response.error.message}` })));
		});
	});

/**
 * `program run`: makes the run's directory, copies the program into its workspace as `program.ts`, takes the game's control session, starts the broker,
 * registers one execution on the runtime socket and runs `bun run /work/program.ts` in a sandbox container with the execution's token. When the program ends,
 * the execution ends, which releases any key it still held; a program that dies sooner lets go when its connection closes. Resolves with the program's exit status.
 */
export const runProgram = async (options: ProgramRun, onStarted: (proc: Bun.Subprocess) => void = () => undefined): Promise<Result<{ layout: RunLayout; exitCode: number }, ProgramNotRun>> => {
	const layout = runLayout(options.runsRoot, options.run);
	const fail = (message: string) => Result.err(new ProgramNotRun({ message }));

	const made = Result.try(() => {
		for (const dir of [layout.dir, layout.workspace, layout.control, layout.records]) mkdirSync(dir, { mode: 0o700 });
		copySdk(layout.sdk);
		copyFileSync(options.program, join(layout.workspace, "program.ts"));
	});

	if (made.isErr()) return fail(`cannot make the run directory ${layout.dir}: ${String(made.error)}`);
	const trace = openTraceFile(layout.trace, layout.workspace);

	if (trace.isErr()) return fail(trace.error.message);

	const configured = Result.try(() => {
		if (options.aiConfig === undefined) return undefined;

		if (!Value.Check(AiConfig, options.aiConfig)) throw new Error("invalid AI config");

		return createAi(configuredAiOptions(options.aiConfig, layout.records, options.env));
	});

	if (configured.isErr()) {
		trace.value.close();

		return fail("the AI configuration or route credentials are invalid");
	}

	const ai = configured.value;
	const game = new Game(options.port, options.clock);
	const started = await game.start();

	if (started.isErr()) {
		trace.value.close();

		return fail(`the game's control session: ${started.error.message}`);
	}

	const broker = await startBroker({ ai, run: options.run, socketPath: layout.socket, runtimeSocketPath: layout.runtimeSocket, trace: trace.value, game });

	if (broker.isErr()) {
		await game.close();
		trace.value.close();

		return fail(broker.error.message);
	}

	const finish = async <T>(result: Result<T, ProgramNotRun>): Promise<Result<T, ProgramNotRun>> => {
		await broker.value.stop();
		trace.value.close();

		return result;
	};

	const registered = await askRuntime(layout.runtimeSocket, { id: "register", kind: "execution.register" });

	if (registered.isErr()) return finish(fail(registered.error.message));

	const spec = workspaceUnder(options.runsRoot, layout.workspace).andThen((workspace) =>
		hostPath(layout.sdk).andThen((sdk) =>
			brokerSocketAt(layout.socket).andThen((brokerSocket) =>
				executionToken(registered.value.token).map((token) => ({ workspace, docs: sdk, sdk, brokerSocket, executionToken: token, image: options.image, command: ["bun", "run", `${WORKSPACE_MOUNT}/program.ts`] })),
			),
		),
	);

	if (spec.isErr()) return finish(fail(spec.error.message));
	const proc = await launch(spec.value, options.stdio, options.env, options.stateRoot);

	if (proc.isErr()) return finish(fail(proc.error.message));
	onStarted(proc.value);
	const exitCode = await proc.value.exited;
	const ended = await askRuntime(layout.runtimeSocket, { id: "end", kind: "execution.end", execution: registered.value.execution });

	return finish(ended.map(() => ({ layout, exitCode })));
};
