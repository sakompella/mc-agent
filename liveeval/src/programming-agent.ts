import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { openSync } from "node:fs";
import { hostname } from "node:os";
import { relative } from "node:path";
import { Bridge } from "@lamo/tools/bridge";
import type { GameSet } from "@lamo/tools/site";
import { Effect, FileSystem, Match, Option, Predicate, Schema, type Scope } from "effect";
import { type Json, parseRecordedManifest, type RecordedManifest, type TraceLine } from "../../sandbox/src/records.ts";
import { agentPauses, RATE_LIMITED } from "./availability.ts";
import { recordClientFrames, type Recording } from "./client-frames.ts";
import { type ClientNotReady, readyProbe } from "./client-ready.ts";
import { restartClient } from "./client-restart.ts";
import { agentRunMetrics, GAME_ACTIONS, readTrace } from "./code-metrics.ts";
import type { AgentReport, Client, Contestant, ManifestRead, Needs } from "./contestant.ts";
import { AGENT_FILES, AGENT_SPEC, type AgentSettings, agentRecord, agentSettings, MANIFEST_UNREADABLE, readAgentManifest, UNKNOWN_CLIENT, type Usage } from "./run-files.ts";
import { taskNamed } from "./bench-tasks.ts";
import { encodeSpec, type LoadedSpec } from "./run-spec.ts";
import { RunFailed } from "./world-backup.ts";

/** Run from sandbox/, as its README says; the checkout's .env holds the model endpoints. */
const COMMAND = ["bun", "--env-file=../.env", "src/cli.ts", "agent"];

const RECONCILE_COMMAND = ["bun", "src/cli.ts", "reconcile"];

/** The runtime inspects the image and writes its manifest before it starts a container. */
const MANIFEST_WAIT_MS = 120_000;

/** The agent's post-run turn is bounded at 600 s (POST_RUN_LIMITS in sandbox/src/main-loop/post-run.ts), then it stops its runtime. */
const POST_RUN_WAIT = "660 seconds";

/** How long a terminated agent may take to exit before it is killed. */
const STOP_GRACE = "10 seconds";

/** All of the evaluator's environment the agent gets: its routes' keys come from the checkout's .env, and LAMO_SANDBOX_PODMAN names the flake's podman the launcher runs. */
const PASSED_ENV = ["PATH", "HOME", "TMPDIR", "XDG_CACHE_HOME", "LAMO_SANDBOX_PODMAN"];

const TOKEN_FIELDS = [
	["input", "input"],
	["output", "output"],
	["cache_read", "cacheRead"],
	["cache_write", "cacheWrite"],
] as const;

const decodeSettled = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));

const textOr = (value: Schema.Json | undefined, fallback: string): string => (Predicate.isString(value) ? value : fallback);

const numberOr = (value: Schema.Json | undefined, fallback: number): number => (Predicate.isNumber(value) ? value : fallback);

/**
 * What the run's trace counts. `mind_turns` are the main loop's replies; `model_calls` has them as `mind`, the compaction summaries it
 * asked for as `compaction`, and the calls agent code made that reached the route. An input is applied when its game action was answered `ok`, refused when it came back an error or the broker
 * refused it. `rate_limited_calls` are refusals the agent gave up on before the post-run turn: replies that failed with one, and calls whose
 * last answer was a 429 or 529. `tokens` and `cost_usd` sum the replies, the summaries and those calls; `cost_usd` is null when nothing recorded a cost or one of them recorded its cost as unknown, null.
 */
export interface TraceUse {
	readonly usage: Omit<Usage, "papercuts" | "bash_commands">;
	readonly rateLimitedCalls: number;
}

export const traceUse = (lines: ReadonlyArray<TraceLine>): TraceUse => {
	const turns = lines.filter((line) => line.kind === "turn");
	const summaries = lines.filter((line) => line.kind === "compaction");
	const calls = lines.filter((line) => line.kind === "model-call" && Array.isArray(line.attrs["httpStatuses"]) && line.attrs["httpStatuses"].length > 0);
	const actions = lines.filter((line) => line.kind === "game-action");
	const refusedByBroker = lines.filter((line) => line.kind === "event" && line.status === "refused" && GAME_ACTIONS.has(line.name));
	const costs = [...turns, ...summaries, ...calls].flatMap((line) => (Predicate.isNumber(line.attrs["cost"]) ? [line.attrs["cost"]] : []));
	const unknownCost = [...turns, ...summaries, ...calls].some((line) => line.attrs["cost"] === null);
	const postRun = lines.find((line) => line.kind === "phase" && line.name === "post-run")?.start;
	const played = (line: TraceLine): boolean => postRun === undefined || line.start < postRun;

	const lastStatus = (line: TraceLine): Schema.Json | undefined => {
		const statuses = line.attrs["httpStatuses"];

		return Array.isArray(statuses) ? statuses.at(-1) : undefined;
	};

	const rateLimited =
		turns.filter(played).filter((line) => RATE_LIMITED.test(textOr(line.attrs["error"], ""))).length +
		calls.filter(played).filter((line) => lastStatus(line) === 429 || lastStatus(line) === 529).length;

	const tokens = { input: 0, output: 0, cache_read: 0, cache_write: 0 };

	for (const line of [...turns, ...summaries, ...calls]) {
		const used = line.attrs["tokens"];

		if (!Predicate.isObject(used) || Array.isArray(used)) continue;

		for (const [key, name] of TOKEN_FIELDS) tokens[key] += numberOr(used[name], 0);
	}

	const named = new Map<string, number>();

	for (const line of calls) named.set(line.name, (named.get(line.name) ?? 0) + 1);

	const summaryCalls: Array<[string, number]> = summaries.length === 0 ? [] : [["compaction", summaries.length]];

	return {
		usage: {
			cost_usd: costs.length === 0 || unknownCost ? null : costs.reduce((total, cost) => total + cost, 0),
			tokens,
			mind_turns: turns.length,
			model_calls: Object.fromEntries([["mind", turns.length], ...summaryCalls, ...named]),
			inputs_applied: actions.filter((line) => line.status === "ok").length,
			inputs_refused: actions.filter((line) => line.status === "error").length + refusedByBroker.length,
			executions: lines.filter((line) => line.kind === "execution").length,
		},
		rateLimitedCalls: rateLimited,
	};
};

const agentEnv = (): Record<string, string> => Object.fromEntries(PASSED_ENV.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name] ?? ""]])));

const exited = (child: ChildProcess): Effect.Effect<void> =>
	child.exitCode !== null || child.signalCode !== null ? Effect.void : Effect.callback<void>((resume) => void child.once("exit", () => resume(Effect.void)));

/** SIGKILL to the process group `child` leads, started `detached`; nothing when the group is gone already. */
const killGroup = (child: ChildProcess): Effect.Effect<void> => {
	const { pid } = child;

	return pid === undefined ? Effect.void : Effect.ignore(Effect.try(() => process.kill(-pid, "SIGKILL")));
};

/** Whether the child exited within `wait`. */
const exitsWithin = (child: ChildProcess, wait: Parameters<typeof Effect.sleep>[0]): Effect.Effect<boolean> => Effect.raceFirst(Effect.as(exited(child), true), Effect.as(Effect.sleep(wait), false));

const jsonLines = (path: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		return (yield* fs.exists(path)) ? (yield* fs.readFileString(path)).split("\n").filter((line) => line.trim() !== "").length : 0;
	}).pipe(Effect.orElseSucceed(() => 0));

/** The manifest's `outcome`, which the runtime writes as an object once the run ended; null before. */
const outcomeOf = (manifest: RecordedManifest | null): { readonly [key: string]: Json } | null => {
	const outcome = manifest?.outcome ?? null;

	return Predicate.isObject(outcome) && !Array.isArray(outcome) ? outcome : null;
};

const NO_MANIFEST = "no agent manifest";

const NO_OUTCOME = "no outcome in the agent's manifest";

/**
 * How each message `agentReport` fails with when the agent's records, not its play, leave no score starts: such a run played to its end, and `verifier.json`
 * keeps its score (#258). An outcome that is not an end is the agent's own failure, not one of these.
 */
export const RECORDS_FAILURES: ReadonlyArray<string> = [MANIFEST_UNREADABLE, NO_MANIFEST, NO_OUTCOME];

/**
 * What an agent's run directory says of its run, for the run record's usage and validity, with `clientFrames` as the evaluator recorded them. `ended` is how the
 * agent's process ended: its exit code, whether the evaluator stopped it (SIGTERM or a planned kill) and whether it was a planned kill. Fails when the agent left no
 * score: no manifest, a manifest that does not parse, no outcome though it ended by itself, or an outcome that is not an end (`agent failed`), but after a kill.
 */
export const agentReport = (records: string, ended: { readonly exitCode: number | null; readonly stopped: boolean; readonly killed: boolean }, clientFrames: AgentReport["clientFrames"]) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const manifestFile = `${records}/${AGENT_FILES.agent_manifest}`;
		const manifest = yield* readAgentManifest(manifestFile);

		if (manifest === null) return yield* new RunFailed({ reason: `${NO_MANIFEST} after agent exit ${String(ended.exitCode)}: ${manifestFile}` });
		const outcome = outcomeOf(manifest);

		if (outcome === null && !ended.stopped) return yield* new RunFailed({ reason: `${NO_OUTCOME} after agent exit ${String(ended.exitCode)}: ${manifestFile}` });

		if (outcome !== null && !("ended" in outcome) && !(ended.killed && "interrupted" in outcome)) return yield* new RunFailed({ reason: `agent failed: ${JSON.stringify(outcome)}` });
		const trace = yield* readTrace(`${records}/${AGENT_FILES.trace}`).pipe(Effect.mapError((error) => new RunFailed({ reason: error.message })));
		const code = yield* agentRunMetrics(records).pipe(Effect.mapError((error) => new RunFailed({ reason: error.message })));
		const bash = yield* fs.readDirectory(`${records}/${AGENT_FILES.bash}`).pipe(Effect.orElseSucceed(() => []));
		const { usage, rateLimitedCalls } = traceUse(trace);
		const pauses = yield* agentPauses(manifest, trace, `${records}/${AGENT_FILES.rate_limits}`).pipe(Effect.mapError((error) => new RunFailed({ reason: error.message })));

		const idle =
			outcome !== null && "idleS" in outcome
				? {
						idle_s: numberOr(outcome["idleS"], 0),
						last_turn_s: Predicate.isNumber(outcome["lastTurnS"]) ? outcome["lastTurnS"] : null,
						quiet_s: numberOr(outcome["quietS"], 0),
						nudges: numberOr(outcome["nudges"], 0),
					}
				: {};

		return {
			usage: { ...usage, papercuts: yield* jsonLines(`${records}/${AGENT_FILES.papercuts}`), bash_commands: bash.filter((name) => name.endsWith(".json")).length, ...idle },
			agentOutcome: outcome === null ? null : textOr(outcome["ended"], "interrupted"),
			rateLimitedCalls,
			pauses,
			clientFrames,
			code,
		} satisfies AgentReport;
	});

export interface ProgrammingAgentOptions {
	readonly root: string;
	readonly set: GameSet;
	readonly server: { readonly host: string; readonly port: number };
	readonly spec: LoadedSpec;
	readonly command?: ReadonlyArray<string>;
	readonly reconcileCommand?: ReadonlyArray<string>;
	/** How a client that fails the ready probe is restarted; by default `tools/mc.sh --set NAME restart-client` (`client-restart.ts`). */
	readonly restartClient?: Effect.Effect<void, ClientNotReady, Needs>;
	readonly runsRoot?: string;
	readonly image?: string;
	/** The segment of a stopped run this one goes on from (`sandbox/src/cli.ts`, `--continue`): its agent's run directory, why it stopped, the run's play time. */
	readonly continued?: { readonly from: string; readonly why: string; readonly played_s: number };
	/** The team run's directory, with its roster and shared folder (`team.ts`, `sandbox/src/cli.ts --team-dir`), when the agent plays in a team. */
	readonly teamDir?: string;
}

/**
 * The programming agent (`sandbox/src/cli.ts agent`) on the set. Its run lives under `runsRoot/<run-id>/` with the evaluator's run id; the
 * evaluator's own directory is never mounted, and the process gets nothing of the evaluator's environment but PASSED_ENV.
 */
export const programmingAgent = (options: ProgrammingAgentOptions): Effect.Effect<Contestant, never, FileSystem.FileSystem> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const sandbox = `${options.root}/sandbox`;
		const command = options.command ?? COMMAND;
		const reconcileCommand = options.reconcileCommand ?? RECONCILE_COMMAND;
		const runsRoot = options.runsRoot ?? `${options.root}/logs/programming-runs`;
		const imageFile = JSON.parse(yield* fs.readFileString(`${sandbox}/image.json`).pipe(Effect.orDie));
		const image = options.image ?? `${String(imageFile.name)}:${String(imageFile.tag)}`;
		const player = options.set.player;

		const probe = yield* readyProbe(options.set, {
			restart: options.restartClient ?? restartClient(options.root, options.set),
			restartAfterSetUp: options.spec.play.kind !== "free",
			tickRate: options.spec.server.tick_rate,
		});

		let child: ChildProcess | undefined;
		let terminated = false;
		let killed = false;
		let runDir: string | undefined;
		let sourceFrameSize: { readonly width: number; readonly height: number } | null = null;
		let started: { readonly settings: AgentSettings; readonly manifest: ManifestRead } | undefined;
		let frames: Recording | undefined;
		let framesSummary: AgentReport["clientFrames"] = null;

		const ended = Effect.sync(() => child !== undefined && (child.exitCode !== null || child.signalCode !== null));
		const agentDir = (dir: string): string => `${runsRoot}/${dir.split("/").at(-1) ?? dir}`;

		const client: Effect.Effect<Client, never, Bridge> = Effect.gen(function* () {
			const bridge = yield* Bridge;
			const health = yield* Effect.option(bridge.health);
			const frame = yield* Effect.option(bridge.frame({ format: "png", size: "source" }));

			sourceFrameSize = Option.getOrUndefined(frame)?.source ?? null;
			const machine = options.set.clientSsh?.at(-1) ?? hostname();

			if (Option.isNone(health)) return { ...UNKNOWN_CLIENT, machine, frame: sourceFrameSize };
			const known = health.value;

			return {
				machine,
				minecraft: known.minecraft_version,
				mod: known.mod_version,
				mod_sha256: known.mod_sha256 ?? null,
				renderer: known.renderer,
				frame: sourceFrameSize,
				fov: known.fov,
				gamma: known.gamma ?? null,
			};
		});

		const waitForManifest = (dir: string) =>
			Effect.gen(function* () {
				const manifest = `${agentDir(dir)}/${AGENT_FILES.agent_manifest}`;
				const deadline = Date.now() + MANIFEST_WAIT_MS;

				while (!(yield* fs.exists(manifest).pipe(Effect.orElseSucceed(() => false)))) {
					if (yield* ended) {
						const tail = (yield* fs.readFileString(`${dir}/agent.stderr.log`).pipe(Effect.orElseSucceed(() => ""))).slice(-300).trim();

						return yield* new RunFailed({ reason: `agent exit ${String(child?.exitCode ?? child?.signalCode)} with no run records: ${tail || "no output"}` });
					}

					if (Date.now() > deadline) return yield* new RunFailed({ reason: `agent wrote no manifest in ${MANIFEST_WAIT_MS / 1000} s` });
					yield* Effect.sleep("50 millis");
				}

				const written = yield* fs.readFile(manifest).pipe(Effect.orDie);
				const read = { path: relative(dir, manifest), sha256: createHash("sha256").update(written).digest("hex") };
				const parsed = parseRecordedManifest(new TextDecoder().decode(written));

				if (parsed.isErr()) return yield* new RunFailed({ reason: `the agent's first manifest is unreadable: ${manifest}: ${parsed.error.message}` });

				return { settings: agentSettings(parsed.value, []), manifest: read };
			});

		const start = (objective: string, seconds: number, dir: string): Effect.Effect<void, RunFailed, Scope.Scope | Bridge | FileSystem.FileSystem> =>
			Effect.gen(function* () {
				if (sourceFrameSize === null) return yield* new RunFailed({ reason: "client did not report its source frame size" });
				const { bridgeUrl, bridgeTokenFile } = options.set;

				if (bridgeUrl === undefined || bridgeTokenFile === undefined) return yield* new RunFailed({ reason: `set ${options.set.name} has no client` });
				const agentSpec = `${dir}/${AGENT_SPEC}`;

				const { play } = options.spec;

				const milestones = Match.value(play).pipe(
					Match.discriminators("kind")({ bench: ({ task }) => taskNamed(task)?.milestones, free: (own) => own.milestones }),
					Match.orElse(() => undefined),
				);

				yield* fs
					.writeFileString(
						agentSpec,
						`${JSON.stringify(encodeSpec({ ...options.spec, seconds, play: milestones === undefined ? { kind: "free", objective } : { kind: "free", objective, milestones } }), null, 2)}\n`,
					)
					.pipe(Effect.orDie);
				yield* fs.makeDirectory(runsRoot, { recursive: true }).pipe(Effect.orDie);

				const flags = [
					"--runs-root",
					runsRoot,
					"--run-id",
					dir.split("/").at(-1) ?? dir,
					"--image",
					image,
					"--bridge",
					bridgeUrl,
					"--token-file",
					bridgeTokenFile,
					"--config",
					agentSpec,
					"--player",
					player,
					"--server",
					`${options.server.host}:${options.server.port}`,
					"--liveeval-set",
					options.set.name,
				];

				if (options.set.controlLeaseMs !== undefined) flags.push("--control-lease-ms", String(options.set.controlLeaseMs));

				if (options.teamDir !== undefined) flags.push("--team-dir", options.teamDir);

				if (options.continued !== undefined) {
					const continued = `${dir}/continue.json`;

					yield* fs.writeFileString(continued, `${JSON.stringify(options.continued)}\n`).pipe(Effect.orDie);
					flags.push("--continue", continued);
				}

				runDir = dir;
				frames = yield* recordClientFrames(dir);
				const log = openSync(`${dir}/agent.stderr.log`, "w");
				const [program = "bun", ...rest] = command;

				child = yield* Effect.try({
					try: () => spawn(program, [...rest, ...flags], { cwd: sandbox, env: agentEnv(), stdio: ["ignore", log, log], detached: true }),
					catch: (error) => new RunFailed({ reason: `agent did not start: ${String(error)}` }),
				});
				started = yield* waitForManifest(dir);
			});

		const stopFrames = Effect.gen(function* () {
			if (frames !== undefined) framesSummary = { ...(yield* frames.stop) };
			frames = undefined;
		});

		/** The agent gets the SIGTERM, to stop what it started itself; whatever of its process group is left after it exits or the grace is killed. */
		const stop = Effect.gen(function* () {
			const running = child;

			if (running !== undefined) {
				if (!(yield* ended)) {
					running.kill("SIGTERM");
					terminated = true;
				}

				yield* exitsWithin(running, STOP_GRACE);
				yield* killGroup(running);
				yield* exited(running);
			}
		}).pipe(Effect.ensuring(stopFrames));

		const kill = Effect.gen(function* () {
			const running = child;
			const dir = runDir;

			if (running === undefined || dir === undefined) return { exit_code: -1, settled: null };

			yield* killGroup(running);
			yield* exited(running);
			killed = true;
			const [program = "bun", ...rest] = reconcileCommand;
			const errors = openSync(`${dir}/reconcile.stderr.log`, "w");
			const settled = spawn(program, [...rest, agentDir(dir)], { cwd: sandbox, env: agentEnv(), stdio: ["ignore", "pipe", errors] });
			let printed = "";

			settled.stdout?.on("data", (chunk: Buffer) => {
				printed += chunk.toString();
			});
			yield* exited(settled);

			return { exit_code: settled.exitCode ?? -1, settled: Option.getOrNull(decodeSettled(printed)) };
		});

		const finish = (cut: Effect.Effect<void>) =>
			Effect.gen(function* () {
				const running = child;

				if (running === undefined || (yield* ended)) return;
				running.kill("SIGUSR1");
				yield* Effect.raceFirst(exitsWithin(running, POST_RUN_WAIT), Effect.as(cut, false));
			});

		const report = (dir: string) => agentReport(agentDir(dir), { exitCode: child?.exitCode ?? null, stopped: terminated || killed, killed }, framesSummary);

		return {
			kind: "programming",
			label: options.spec.label,
			player,
			admitted: () => Effect.void,
			client,
			ticking: probe.ticking,
			ready: probe.ready,
			clientReady: probe.result,
			start,
			pauseEvents: (dir) => `${agentDir(dir)}/${AGENT_FILES.rate_limits}`,
			ended,
			finish,
			stop,
			kill,
			agent: (dir) =>
				readAgentManifest(`${agentDir(dir)}/${AGENT_FILES.agent_manifest}`).pipe(
					// A scored record is written only after `report` read the same manifest, so only a failed record, whose failure names the unreadable manifest, gets none.
					Effect.orElseSucceed(() => null),
					Effect.map((manifest) => agentRecord({ name: "programming", label: options.spec.label, cmd: command, args: [], sourceFrameSize, agentDir: agentDir(dir), manifest })),
				),
			settings: Effect.sync(() => started?.settings ?? agentSettings(null, [])),
			manifest: Effect.sync(() => started?.manifest ?? null),
			process: Effect.sync(() => (child?.pid === undefined || runDir === undefined ? null : { pid: child.pid, workspace: `${agentDir(runDir)}/workspace` })),
			report,
		} satisfies Contestant;
	});
