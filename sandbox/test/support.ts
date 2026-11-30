import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { systemClock } from "../src/bridge/clock.ts";
import { GameSim, type SimOptions } from "./sim/game-sim.ts";
import { World } from "./sim/world.ts";
import type { Applied, Held, HelperRead, Mcsdk, Outcome } from "../../mcsdk/src/public.ts";
import { connect } from "../../mcsdk/src/client.ts";
import { type Broker, type BrokerOptions, startBroker } from "../src/broker.ts";
import { Game } from "../src/game.ts";
import { checkoutImageInputs } from "../src/image-inputs.ts";
import type { Papercut } from "../src/protocol.ts";
import { Result } from "better-result";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { checkPodman, pinnedPodman, imageRef, LAUNCHER_STATE, podmanEnv, stateDirAt, writeConfigDir } from "../src/launcher.ts";
import { Refused } from "../src/podman-host.ts";
import type { MainLoopEvent } from "../src/main-loop/event-text.ts";
import type { RunAbout } from "../src/manifest.ts";
import { type Runtime, type RuntimeOptions, runLayout, startRuntime, type Unshare } from "../src/runtime.ts";
import { libraryBundle } from "../src/run-sdk.ts";
import { type Json, openTraceFile, readTraceFile, type TraceFile, type TraceLine } from "../src/trace.ts";

export const SANDBOX_DIR = join(import.meta.dir, "..");

/** A game action's result as the broker sent it: a hold's `settled`, which the SDK adds, left out. */
export const asWire = (result: Outcome<Applied | Held>) => {
	if (result.isErr()) return { ok: false, error: result.error };
	const { settled: _settled, ...value } = { settled: null, ...result.value };

	return { ok: true, value };
};

export const runIn = async (command: string[], env: NodeJS.ProcessEnv = process.env): Promise<{ code: number; stdout: string; stderr: string }> => {
	const proc = Bun.spawn(command, { cwd: SANDBOX_DIR, env, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);

	return { code, stdout, stderr };
};

/** Plain podman in the launcher's state `state`, with the configuration and environment a launch has but none of its checks: for the tests' own image commands. */
export const statePodman = async (args: string[], state: string = LAUNCHER_STATE): Promise<{ code: number; stdout: string; stderr: string }> => {
	const stateDir = stateDirAt(state).unwrap();
	const configDir = writeConfigDir(stateDir).unwrap();
	const ran = await runIn([pinnedPodman().unwrap(), ...args], podmanEnv(process.env.PATH ?? "", configDir, stateDir));

	rmSync(configDir, { recursive: true, force: true });

	return ran;
};

/**
 * Why a file's container tests cannot run here, or null: the pinned Podman is missing, or `image` is not in the launcher's store. A podman the launcher refuses fails the tests instead, since that is the launcher's to explain.
 * With `LAMO_REQUIRE_IMAGES=1`, as the merge gate sets it, a reason throws, so the file fails instead of skipping.
 */
export const containerSkip = async (tests: string, image: string): Promise<string | null> => {
	const reason = pinnedPodman().isErr()
		? "the pinned Podman binary is unavailable; run inside nix develop"
		: (await checkPodman(process.env)).isErr() || (await statePodman(["image", "exists", image])).code === 0
			? null
			: `image ${image} is not in the launcher's store; build and load it as described in sandbox/README.md`;

	if (reason !== null && process.env.LAMO_REQUIRE_IMAGES === "1") throw new Error(`${tests} cannot run, and LAMO_REQUIRE_IMAGES is set: ${reason}`);

	if (reason !== null) console.warn(`SKIPPED ${tests}: ${reason}`);

	return reason;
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
	const answer = await connection.send({ id: "hello", kind: "hello", ...hello });

	// SAFETY: the broker answers hello with the execution it made.
	return { ...connection, execution: (answer.result as { execution: string }).execution };
};

/** A papercut report as the broker handed it on, with its stamp. */
export type PapercutFiled = { report: Papercut; stamp: { execution: string; span: string; phase: "play" | "post-run" }; claimed: { parent: string | null } };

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

/** The broker of one run on real sockets, driving the game simulator (`sim/`) in real time, with the simulator options in `more`. */
export const simRun = async (
	world: World = new World(),
	{
		reads,
		heartbeats,
		...more
	}: Pick<SimOptions, "aims" | "crosshair" | "subtitles" | "visibleSurfaces" | "around" | "heightGrid"> & { reads?: readonly HelperRead[]; heartbeats?: BrokerOptions["heartbeats"] } = {},
): Promise<SimRun> => {
	const run = tempRun("broker-test-");
	const sim = new GameSim({ clock: systemClock, world, ...more });

	void sim.start();
	const game = new Game(sim, systemClock);

	(await game.start()).unwrap();
	const trace = openTraceFile(run.layout.trace, run.layout.workspace).unwrap();
	const papercuts: PapercutFiled[] = [];

	const broker = (
		await startBroker({
			run: "run-1",
			socketPath: run.layout.socket,
			runtimeSocketPath: run.layout.runtimeSocket,
			trace,
			game,
			reads,
			heartbeats,
			papercut: (report, stamp, claimed) => papercuts.push({ report, stamp, claimed }),
		})
	).unwrap();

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

/** Where the SDK is on this host. A run's programs on the host import it through a `node_modules` beside the run. */
export const MCSDK_DIR = join(SANDBOX_DIR, "..", "mcsdk");

/** The SDK's library bundle for containers a test starts outside a run, kept in the temporary directory and shared by the tests, as the runs under one root share theirs. */
export const testLibraries = (): string => libraryBundle(join(realpathSync(tmpdir()), "lamo-sdk-libraries")).path;

/** The runtime's `unshare` for a run whose workspace belongs to the test's own user: the command, run directly. */
export const hostUnshare: Unshare = async (command) => {
	const ran = await runIn([...command]);

	return ran.code === 0 ? Result.ok(ran.stdout) : Result.err(new Refused({ message: ran.stderr }));
};

/** A host environment rooted at a run's workspace, as the main loop's in tests that run no container; with `brokerSocket` its commands' programs reach that broker. It never ends. */
let testerSeq = 1_000_000;

/** A chat message from the player `tester` as a main-loop event, so a test can start a turn with `text`. Its seq is far above the game's own, so it never shares an event id. */
export const testerSays = (text: string): MainLoopEvent => ({ kind: "chat", event: { kind: "chat", seq: ++testerSeq, time: new Date().toISOString(), sender: "tester", own: false, text } });

/** An event's text without the time the main loop puts in front of it. */
export const untimed = (text: string): string => text.replace(/^\[\d{2}:\d{2}:\d{2} UTC, \d+:\d{2}:\d{2} elapsed\] /, "");

export const hostEnv = async (workspace: string, brokerSocket?: string): Promise<NodeExecutionEnv & { closed: false }> =>
	Object.assign(
		new NodeExecutionEnv({ cwd: workspace, shellPath: Bun.which("bash") ?? "/bin/bash", shellEnv: brokerSocket === undefined ? undefined : { ...process.env, MCSDK_BROKER: brokerSocket } }),
		{ closed: false as const },
	);

/** What the simulator runtime's image inspection answers. */
export const SIM_IMAGE_ID = "sim-image-id";

/** The simulator runtime's image: the inputs label of the checkout's own build, so it is not stale. */
export const SIM_IMAGE = { id: SIM_IMAGE_ID, inputs: checkoutImageInputs() };

/** The set of a run against the simulator. */
export const SIM_SET = { player: "sim", server: null, client: null };

export const SIM_ABOUT: RunAbout = { harness: "program-run", objective: "a test", set: SIM_SET, mainModel: null, timeCapS: null, tools: null, imageWindow: null };

/** `stop` stops the runtime and removes the run; `remove` only removes it, after a test stopped the runtime itself to read what it left. */
export type SimRuntime = { root: string; sim: GameSim; runtime: Runtime; write: (program: string, source: string) => void; stop: () => Promise<void>; remove: () => void };

/** A runtime against the game simulator playing `world` in real time, with the model table, route variables and switches in `more`, and every frame `framePng` when given. Programs import `mcsdk` through a `node_modules` beside the run. */
export const simRuntime = async (
	more: Partial<
		Pick<
			RuntimeOptions,
			| "aiConfig"
			| "env"
			| "about"
			| "rateLimitPolicy"
			| "onRateLimitGiveUp"
			| "knowledgeSeed"
			| "wikiDirectory"
			| "unshare"
			| "reads"
			| "gridReach"
			| "porcelain"
			| "frames"
			| "bashWaitMs"
			| "frameFormat"
			| "team"
			| "aiConfig"
			| "env"
			| "about"
			| "rateLimitPolicy"
			| "onRateLimitGiveUp"
			| "knowledgeSeed"
			| "library"
			| "unshare"
			| "reads"
			| "gridReach"
			| "porcelain"
			| "frames"
			| "bashWaitMs"
			| "frameFormat"
			| "team"
		>
	> = {},
	world: World = new World(),
	framePng?: Uint8Array,
): Promise<SimRuntime> => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "runtime-test-")));

	mkdirSync(join(root, "node_modules"));
	symlinkSync(MCSDK_DIR, join(root, "node_modules", "mcsdk"));
	const sim = new GameSim({ clock: systemClock, world, framePng });

	void sim.start();

	const runtime = (
		await startRuntime({
			runsRoot: root,
			run: "run-1",
			image: imageRef("unused.test/image:1").unwrap(),
			port: sim,
			clock: systemClock,
			about: SIM_ABOUT,
			unshare: hostUnshare,
			inspectImage: async () => Result.ok(SIM_IMAGE),
			...more,
		})
	).unwrap();

	return {
		root,
		sim,
		runtime,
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
