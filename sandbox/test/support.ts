import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { systemClock } from "../src/bridge/clock.ts";
import { GameSim } from "./sim/game-sim.ts";
import { World } from "./sim/world.ts";
import { connect, type Mcsdk } from "../../mcsdk/src/client.ts";
import { type Broker, startBroker } from "../src/broker.ts";
import { Game } from "../src/game.ts";
import { type Papercut, PROTOCOL_VERSION } from "../src/protocol.ts";
import { Result } from "better-result";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { type Container, imageRef, LAUNCHER_STATE, podmanEnv, Refused, SDK_MOUNT, stateDirAt, WORKSPACE_MOUNT, writeConfigDir } from "../src/launcher.ts";
import type { RunAbout } from "../src/manifest.ts";
import { type Launch, type Runtime, type RuntimeOptions, runLayout, startRuntime, type Unshare } from "../src/runtime.ts";
import { type Json, openTraceFile, readTraceFile, type TraceFile, type TraceLine } from "../src/trace.ts";

export const SANDBOX_DIR = join(import.meta.dir, "..");

export const runIn = async (command: string[], env: NodeJS.ProcessEnv = process.env): Promise<{ code: number; stdout: string; stderr: string }> => {
	const proc = Bun.spawn(command, { cwd: SANDBOX_DIR, env, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);

	return { code, stdout, stderr };
};

/** Plain podman in the launcher's state `state`, with the configuration and environment a launch has but none of its checks: for the tests' own image commands. */
export const statePodman = async (args: string[], state: string = LAUNCHER_STATE): Promise<{ code: number; stdout: string; stderr: string }> => {
	const stateDir = stateDirAt(state).unwrap();
	const configDir = writeConfigDir(stateDir).unwrap();
	const ran = await runIn(["podman", ...args], podmanEnv(process.env.PATH ?? "", configDir, stateDir));

	rmSync(configDir, { recursive: true, force: true });

	return ran;
};

/** A run directory in a private temporary directory, as `program run` lays it out. */
export const tempRun = (prefix: string) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	const layout = runLayout(root, "run-1");

	for (const dir of [layout.dir, layout.workspace, layout.control, layout.records]) mkdirSync(dir, { mode: 0o700 });

	return { root, layout, remove: () => rmSync(root, { recursive: true, force: true }) };
};

export const readTrace = readTraceFile;

/** Sends one line and resolves with the first line that comes back. */
export const ask = (socketPath: string, line: string): Promise<Record<string, Json>> =>
	new Promise((answered, failed) => {
		const socket = createConnection(socketPath);
		let text = "";

		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(`${line}\n`));
		socket.on("error", failed);
		socket.on("data", (chunk: string) => {
			text += chunk;

			if (!text.includes("\n")) return;
			socket.end();
			answered(JSON.parse(text.slice(0, text.indexOf("\n"))));
		});
	});

/** A raw connection: write lines, read answer lines in the order they come. */
export const rawConnection = (socketPath: string) => {
	const socket = createConnection(socketPath);
	const lines: Record<string, Json>[] = [];
	let pending = "";

	socket.setEncoding("utf8");
	socket.on("data", (chunk: string) => {
		const parts = (pending + chunk).split("\n");

		pending = parts.pop() ?? "";
		lines.push(...parts.map((part) => JSON.parse(part)));
	});

	const closed = new Promise<void>((done) => socket.on("close", () => done()));

	return {
		socket,
		closed,
		send: async (request: Record<string, Json>): Promise<Record<string, Json>> => {
			socket.write(`${JSON.stringify(request)}\n`);

			for (;;) {
				const answer = lines.find((line) => line.id === request.id);

				if (answer !== undefined) return answer;
				await Bun.sleep(5);
			}
		},
	};
};

/** A raw connection that said `hello`, and the execution the broker made of it. */
export const rawExecution = async (socketPath: string, hello: Record<string, Json> = {}) => {
	const connection = rawConnection(socketPath);
	const answer = await connection.send({ id: "hello", kind: "hello", protocol: PROTOCOL_VERSION, ...hello });

	// SAFETY: the broker answers hello with the execution it made.
	return { ...connection, execution: (answer.result as { execution: string }).execution };
};

/** A papercut report as the broker handed it on, with its stamp. */
export type PapercutFiled = { report: Papercut; stamp: { execution: string; span: string }; claimed: { parent: string | null } };

/** `control` connects a new execution that has taken control; `runtime` sends one runtime request; `papercuts` are the reports the broker handed on. */
export type SimRun = ReturnType<typeof tempRun> & {
	sim: GameSim;
	world: World;
	broker: Broker;
	trace: TraceFile;
	control: () => Promise<Mcsdk>;
	runtime: (request: Record<string, Json>) => Promise<Record<string, Json>>;
	papercuts: PapercutFiled[];
	lines: () => TraceLine[];
	stop: () => Promise<void>;
};

/** The broker of one run on real sockets, driving the game simulator (`sim/`) in real time. */
export const simRun = async (world: World = new World()): Promise<SimRun> => {
	const run = tempRun("broker-test-");
	const sim = new GameSim({ clock: systemClock, world });

	void sim.start();
	const game = new Game(sim, systemClock);

	(await game.start()).unwrap();
	const trace = openTraceFile(run.layout.trace, run.layout.workspace).unwrap();
	const papercuts: PapercutFiled[] = [];
	const broker = (await startBroker({ run: "run-1", socketPath: run.layout.socket, runtimeSocketPath: run.layout.runtimeSocket, trace, game, papercut: (report, stamp, claimed) => papercuts.push({ report, stamp, claimed }) })).unwrap();
	let asked = 0;
	const runtime = (request: Record<string, Json>) => ask(run.layout.runtimeSocket, JSON.stringify({ id: `rt${++asked}`, ...request }));

	return {
		...run,
		sim,
		world,
		broker,
		trace,
		control: async () => {
			const sdk = connect(run.layout.socket);

			await sdk.core.takeControl();

			return sdk;
		},
		runtime,
		papercuts,
		lines: () => readTrace(run.layout.trace),
		stop: async () => {
			await broker.stop();
			trace.close();
			sim.stop();
			run.remove();
		},
	};
};

/** Where the SDK is on this host. A host-process launch maps the container's `/node_modules/mcsdk` here. */
export const MCSDK_DIR = join(SANDBOX_DIR, "..", "mcsdk");

/**
 * The runtime's launch run as host processes instead of containers: the same commands, with the container paths mapped to the host's and the broker socket given in `MCSDK_BROKER`.
 * Each process it starts is added to `started` with its command. `kill` sends SIGKILL, as `podman kill` does.
 */
/** The environment a container's command runs with on the host. */
type ContainerEnv = { PATH: string; MCSDK_BROKER: string; MCSDK_PARENT?: string };

export const hostLaunch =
	(started: Started[]): Launch =>
	async (spec) => {
		const command = spec.command.map((arg) => (arg === "bun" ? process.execPath : arg.replace(SDK_MOUNT, MCSDK_DIR).replace(WORKSPACE_MOUNT, spec.workspace)));
		const env: ContainerEnv = { PATH: process.env.PATH ?? "", MCSDK_BROKER: spec.brokerSocket };

		if (spec.parent !== null) env.MCSDK_PARENT = spec.parent;
		const proc = Bun.spawn(command, { cwd: spec.workspace, env, stdin: spec.interactive ? "pipe" : "ignore", stdout: "pipe", stderr: "pipe" });
		const container = { proc, kill: async () => void proc.kill("SIGKILL") };

		started.push({ command: spec.command, container });

		return Result.ok(container);
	};

export type Started = { command: readonly string[]; container: Container<"pipe"> };

/** The runtime's `unshare` for a run whose workspace belongs to the test's own user: the command, run directly. */
export const hostUnshare: Unshare = async (command) => {
	const ran = await runIn([...command]);

	return ran.code === 0 ? Result.ok(ran.stdout) : Result.err(new Refused({ message: ran.stderr }));
};

/** A host environment rooted at a run's workspace, as the main loop's in tests that run no container. It never ends. */
export const hostEnv = async (workspace: string): Promise<NodeExecutionEnv & { closed: false }> => Object.assign(new NodeExecutionEnv({ cwd: workspace, shellPath: Bun.which("bash") ?? "/bin/bash" }), { closed: false as const });

/** What the simulator runtime's image inspection answers. */
export const SIM_IMAGE_ID = "sim-image-id";

/** The set of a run against the simulator. */
export const SIM_SET = { player: "sim", server: null, client: null };

export const SIM_ABOUT: RunAbout = { harness: "program-run", objective: "a test", set: SIM_SET, mainModel: null, timeCapS: null, tools: null };

/** `stop` stops the runtime and removes the run; `remove` only removes it, after a test stopped the runtime itself to read what it left. */
export type SimRuntime = { root: string; sim: GameSim; runtime: Runtime; started: Started[]; write: (program: string, source: string) => void; stop: () => Promise<void>; remove: () => void };

/** A runtime whose REPL and jobs are host processes, against the game simulator playing `world` in real time, with the model table, route variables and switches in `more`, and every frame `framePng` when given. Programs import `mcsdk` through a `node_modules` beside the run. */
export const simRuntime = async (more: Partial<Pick<RuntimeOptions, "aiConfig" | "env" | "about" | "rateLimitPolicy" | "onRateLimit" | "autoRespawn">> = {}, world: World = new World(), framePng?: Uint8Array): Promise<SimRuntime> => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "runtime-test-")));

	mkdirSync(join(root, "node_modules"));
	symlinkSync(MCSDK_DIR, join(root, "node_modules", "mcsdk"));
	const sim = new GameSim({ clock: systemClock, world, framePng });

	void sim.start();
	const started: Started[] = [];
	const runtime = (await startRuntime({ runsRoot: root, run: "run-1", image: imageRef("unused.test/image:1").unwrap(), port: sim, clock: systemClock, about: SIM_ABOUT, launch: hostLaunch(started), unshare: hostUnshare, inspectImage: async () => Result.ok(SIM_IMAGE_ID), ...more })).unwrap();

	return {
		root,
		sim,
		runtime,
		started,
		write: (program, source) => writeFileSync(join(runtime.layout.workspace, program), source),
		stop: async () => {
			await runtime.stop();
			sim.stop();
			rmSync(root, { recursive: true, force: true });
		},
		remove: () => {
			sim.stop();
			rmSync(root, { recursive: true, force: true });
		},
	};
};
