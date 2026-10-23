import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { systemClock } from "../../agent-ts/src/clock.ts";
import { GameSim } from "../../agent-ts/src/sim/game-sim.ts";
import { World } from "../../agent-ts/src/sim/world.ts";
import { type Broker, startBroker } from "../src/broker.ts";
import { Game } from "../src/game.ts";
import { hostPath, LAUNCHER_STATE, podmanConfigFiles, podmanEnv, stateDirAt } from "../src/launcher.ts";
import { runLayout } from "../src/program.ts";
import { type Json, openTraceFile, type TraceFile, type TraceLine } from "../src/trace.ts";

export const SANDBOX_DIR = join(import.meta.dir, "..");

export const runIn = async (command: string[], env: NodeJS.ProcessEnv = process.env): Promise<{ code: number; stdout: string; stderr: string }> => {
	const proc = Bun.spawn(command, { cwd: SANDBOX_DIR, env, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);

	return { code, stdout, stderr };
};

/** Plain podman in the launcher's state `state`, with the configuration and environment a launch has but none of its checks: for the tests' own image commands. */
export const statePodman = async (args: string[], state: string = LAUNCHER_STATE): Promise<{ code: number; stdout: string; stderr: string }> => {
	const stateDir = stateDirAt(state).unwrap();
	const configDir = hostPath(mkdtempSync(join(stateDir, "config-"))).unwrap();

	mkdirSync(join(configDir, "hooks.d"));

	for (const [name, text] of Object.entries(podmanConfigFiles(configDir, stateDir))) writeFileSync(join(configDir, name), text);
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

export const readTrace = (path: string): TraceLine[] =>
	readFileSync(path, "utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line));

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

export type SimRun = ReturnType<typeof tempRun> & { sim: GameSim; world: World; broker: Broker; trace: TraceFile; register: () => Promise<{ execution: string; token: string }>; lines: () => TraceLine[]; stop: () => Promise<void> };

/** The broker of one run on real sockets, driving agent-ts's game simulator in real time. */
export const simRun = async (world: World = new World()): Promise<SimRun> => {
	const run = tempRun("broker-test-");
	const world = new World();
	const sim = new GameSim({ clock: systemClock, world });

	void sim.start();
	const game = new Game(sim, systemClock);

	(await game.start()).unwrap();
	const trace = openTraceFile(run.layout.trace, run.layout.workspace).unwrap();
	const broker = (await startBroker({ run: "run-1", socketPath: run.layout.socket, runtimeSocketPath: run.layout.runtimeSocket, trace, game })).unwrap();
	let registered = 0;

	return {
		...run,
		sim,
		world,
		broker,
		trace,
		register: async () => {
			const answer = await ask(run.layout.runtimeSocket, JSON.stringify({ id: `reg${++registered}`, kind: "execution.register" }));

			// SAFETY: the runtime socket answers a register with the execution and its token.
			return (answer as { result: { execution: string; token: string } }).result;
		},
		lines: () => readTrace(run.layout.trace),
		stop: async () => {
			await broker.stop();
			trace.close();
			sim.stop();
			run.remove();
		},
	};
};
