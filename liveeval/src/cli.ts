import { join, resolve } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Bridge } from "@lamo/tools/bridge";
import { Rcon, rconTarget } from "@lamo/tools/rcon";
import { Remote } from "@lamo/tools/remote";
import { type GameSet, Sets } from "@lamo/tools/site";
import { Cause, Clock, Console, Deferred, Effect, Exit, Layer, Option, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { arenaLock } from "./arena-lock.ts";
import { benchReport } from "./bench-report.ts";
import { drawTask, TASKS as BENCH_TASKS, taskNamed } from "./bench-tasks.ts";
import { agentRunMetrics } from "./code-metrics.ts";
import { type Contestant, human } from "./contestant.ts";
import { GameConnection } from "./game.ts";
import { exportJob, HARBOR_VERSION } from "./harbor-export.ts";
import { history, tasks } from "./history.ts";
import { Kill } from "./interventions.ts";
import { LABEL, programmingAgent } from "./programming-agent.ts";
import { reachTask } from "./reach.ts";
import { jsonText } from "./run-files.ts";
import { RECORD_FILE, readRecord, recordsIn } from "./run-records.ts";
import { arenaStage, benchStage, runTrial, type Site, Stop, takeDownTaskWorld } from "./runner.ts";
import { drawScene, FAMILIES, type Family, isTargetless } from "./scene.ts";
import { serverVersions, Telemetry } from "./telemetry.ts";
import { TASKS as EARLY_GAME_TASKS } from "./tasks.ts";
import { TestBots } from "./test-bots.ts";
import { placesOf, restoreWorld } from "./world-backup.ts";
import { buildTemplate, loadTemplate, randomSeed, serverDir, templatesDir } from "./worlds.ts";

const ROOT = resolve(import.meta.dir, "..", "..");

const RUNS_DIR = join(ROOT, "logs", "runs");

/** First wait and cap after a run the agent's model service rate-limited; each wait doubles. */
const RATE_LIMIT_WAIT_S = [120, 900] as const;

const TEMPLATE_RUNS = 40;

class UsageError extends Schema.TaggedError<UsageError>()("UsageError", { reason: Schema.String }) {
	override get message(): string {
		return this.reason;
	}
}

const usage = (reason: string) => Effect.fail(new UsageError({ reason }));

const failWith = (message: string) =>
	Console.error(message).pipe(
		Effect.andThen(
			Effect.sync(() => {
				process.exitCode = 1;
			}),
		),
	);

const twoDigits = (value: number): string => String(value).padStart(2, "0");

const siteOf = (set: GameSet): Site => ({
	root: ROOT,
	set,
	places: placesOf(ROOT, set),
	runsDir: RUNS_DIR,
	stamp: Effect.map(Clock.currentTimeMillis, (ms) => {
		const t = new Date(ms);
		const stamp = `${t.getFullYear()}${twoDigits(t.getMonth() + 1)}${twoDigits(t.getDate())}-${twoDigits(t.getHours())}${twoDigits(t.getMinutes())}${twoDigits(t.getSeconds())}`;

		return set.isDefault ? stamp : `${stamp}-${set.name}`;
	}),
});

/** The selected set (`--set`, as LAMO_SET) and the real services a run on it uses. */
const onSelectedSet = <A, E, R>(program: (site: Site) => Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const sets = yield* Sets;
		const set = yield* sets.selected;
		const server = yield* sets.server(set.name);
		const target = yield* rconTarget(set, ROOT);
		const remote = Remote.layer(set);

		const services = Layer.mergeAll(
			Layer.succeed(GameConnection, GameConnection.of({ rcon: Rcon.layer(target) })),
			Bridge.layer(set).pipe(Layer.provide(FetchHttpClient.layer)),
			Telemetry.layer(set, ROOT).pipe(Layer.provide(remote)),
			remote,
			TestBots.layer(join(ROOT, "testbots"), server),
		);

		return yield* Effect.provide(program(siteOf(set)), services);
	});

const trialFlags = {
	aiConfig: Flag.String("ai-config").pipe(Flag.optional, Flag.withDescription("host-side AI alias and spend configuration (default sandbox/ai-defaults.json)")),
	seconds: Flag.Finite("seconds").pipe(Flag.optional, Flag.withDescription("the run's time limit (default the task's)")),
	label: Flag.String("label").pipe(Flag.optional, Flag.withDescription(`names the agent in the run id and the result (default ${LABEL})`)),
	human: Flag.String("human").pipe(Flag.optional, Flag.withDescription("a person plays as this test name (human_ and up to 10 lowercase letters or digits), and no agent runs")),
	agentArgs: Flag.String("agent-args").pipe(Flag.withDefault(""), Flag.withDescription('extra agent flags, e.g. "--model ALIAS"')),
	retryRateLimited: Flag.Int("retry-rate-limited").pipe(
		Flag.withDefault(0),
		Flag.withDescription("run a rate-limited run again up to N times, after a wait of 2 minutes that doubles up to 15 (default 0)"),
	),
};

/** Words of `--agent-args`, split as a shell splits plain words and quotes. */
const words = (text: string): string[] => [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2] ?? match[3] ?? "");

const contestantOf = (site: Site, options: { readonly human: Option.Option<string>; readonly label: Option.Option<string>; readonly agentArgs: string; readonly aiConfig: Option.Option<string> }) =>
	Effect.gen(function* () {
		const sets = yield* Sets;
		const server = yield* sets.server(site.set.name);

		if (Option.isSome(options.human)) return yield* human(options.human.value, server);

		return yield* programmingAgent({
			root: ROOT,
			set: site.set,
			server,
			label: Option.getOrElse(options.label, () => LABEL),
			args: words(options.agentArgs),
			aiConfig: Option.getOrUndefined(Option.map(options.aiConfig, (path) => resolve(path))),
		});
	});

let trialRunning = false;

/** Plays the attempt `once` makes, again while it is rate-limited and retries are left; the rate-limited ones stay in their run directories. */
const played = <E, R>(once: Effect.Effect<{ readonly status: string; readonly run_dir: string }, E, R>, retries: number) =>
	Effect.gen(function* () {
		trialRunning = true;
		let result = yield* once;
		let wait: number = RATE_LIMIT_WAIT_S[0];

		for (let retry = 0; retry < retries && result.status === "rate-limited"; retry++) {
			yield* Console.error(`rate-limited (${result.run_dir}): running it again in ${wait / 60} min`);
			yield* Effect.sleep(`${wait} seconds`);
			result = yield* once;
			wait = Math.min(wait * 2, RATE_LIMIT_WAIT_S[1]);
		}

		yield* Console.log(jsonText(result));
	});

const SEEDED = /^(-?\d+)?$/;

const parseSeeded = <Name extends string>(text: string, names: ReadonlyArray<Name>, what: string) => {
	const [name = "", seed = ""] = text.split(":", 2);
	const known = names.find((each) => each === name);

	if (known === undefined || !SEEDED.test(seed) || !Number.isSafeInteger(Number(seed || 0))) return usage(`${text}: ${what}`);

	return Effect.succeed({ name: known, seed: Number(seed || 0) });
};

const restore = Command.make("restore", {}, () =>
	onSelectedSet((site) =>
		Effect.scoped(
			Effect.andThen(
				arenaLock(site.places.arenaLock),
				GameConnection.use(({ rcon }) => Effect.provide(restoreWorld(site.places, site.set.player), rcon)),
			),
		),
	),
).pipe(Command.withDescription("Puts the arena and the spawnpoint a dead run left changed back."));

const historyCommand = Command.make(
	"history",
	{
		task: Argument.String("task").pipe(Argument.optional, Argument.withDescription("a task id, as early_game-3/pickaxe; without it, every task with run records")),
		runs: Flag.String("runs").pipe(Flag.withDefault(RUNS_DIR), Flag.withDescription("the runs directory")),
	},
	({ task, runs }) => recordsIn(runs).pipe(Effect.flatMap((records) => Console.log(Option.match(task, { onNone: () => tasks(records), onSome: (id) => history(id, records) })))),
).pipe(Command.withDescription("A task's runs by task version, agent version and trial description, or every task with run records."));

const report = Command.make("report", { runs: Argument.String("run-dir").pipe(Argument.variadic({ min: 1 }), Argument.withDescription("bench run directories, each with a run.json")) }, ({ runs }) =>
	Effect.forEach(runs, (runDir) => readRecord(join(runDir, RECORD_FILE))).pipe(Effect.flatMap((records) => Console.log(JSON.stringify(benchReport(records), null, 2)))),
).pipe(Command.withDescription("Success rate, censored time and peak rate per task and condition, counting failed and invalid attempts."));

const exportHarbor = Command.make(
	"export-harbor",
	{
		runs: Argument.String("run-dir").pipe(Argument.variadic({ min: 1 }), Argument.withDescription("run directories, each with a run.json")),
		out: Flag.String("out").pipe(Flag.withDescription("the Harbor job directory to write, new or written by this command before; its name is the job's")),
		includeRaw: Flag.Boolean("include-raw").pipe(
			Flag.withDefault(false),
			Flag.withDescription("also copy the agent's own logs into agent/; they are not built from an allow-list, only scrubbed, so read them before sharing"),
		),
	},
	({ runs, out, includeRaw }) =>
		Effect.gen(function* () {
			const skipped = yield* exportJob(runs, out, includeRaw, ROOT, process.env);

			for (const [runDir, reason] of skipped)
				yield* Console.error(
					`skip   ${
						runDir
							.split("/")
							.filter((part) => part !== "")
							.at(-1) ?? runDir
					}: ${reason}`,
				);
			const count = runs.length - skipped.size;
			yield* Console.log(`${count} exported to ${out}, ${skipped.size} skipped${includeRaw && count > 0 ? " (agent logs copied raw, only scrubbed)" : ""}`);

			if (count === 0) process.exitCode = 1;
		}),
).pipe(Command.withDescription('The runs as one Harbor job, a trial per run (docs/LOGS.md, "Harbor export").'));

const harborCheck = Command.make(
	"harbor-check",
	{
		job: Argument.String("job-dir").pipe(Argument.withDescription("a job directory export-harbor wrote")),
		python: Flag.String("python").pipe(Flag.optional, Flag.withDescription(`an interpreter that has harbor==${HARBOR_VERSION}; without it, uv runs one`)),
	},
	({ job, python }) =>
		Effect.promise(async () => {
			const script = join(ROOT, "liveeval", "harbor_check.py");

			const command = Option.match(python, {
				onNone: () => ["uv", "run", "--no-project", "--with", `harbor==${HARBOR_VERSION}`, "python", script, job],
				onSome: (interpreter) => [interpreter, script, job],
			});

			const checked = Bun.spawn(command, { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, HARBOR_TELEMETRY: "off" } });
			process.exitCode = await checked.exited;
		}),
).pipe(Command.withDescription("Checks a Harbor job directory with Harbor's own models, stats and viewer API; exits 1 on a problem."));

const codeMetricsCommand = Command.make(
	"code-metrics",
	{ run: Argument.String("agent-run-dir").pipe(Argument.withDescription("a programming agent's run directory, with control/trace.jsonl and records/workspace")) },
	({ run }) => agentRunMetrics(run).pipe(Effect.flatMap((metrics) => Console.log(JSON.stringify(metrics, null, 2)))),
).pipe(Command.withDescription('What the agent\'s code did in one run (docs/LIVE_TESTS.md, "Code metrics").'));

const scenesHelp = FAMILIES.map((name) => `${name}:<seed>`).join(" and ");

const liveeval = Command.make(
	"liveeval",
	{
		scene: Argument.String("scene").pipe(Argument.optional, Argument.withDescription(`${scenesHelp}: play the scene's task`)),
		task: Flag.String("task").pipe(Flag.optional, Flag.withDescription("table or pickaxe for early_game, reach for cliff_ledge")),
		stallSeconds: Flag.Finite("stall-seconds").pipe(Flag.optional, Flag.withDescription("end a reach run as stalled after this many seconds of play without getting nearer the gold (default 60)")),
		killAt: Flag.Finite("kill-at").pipe(Flag.optional, Flag.withDescription("SIGKILL the agent after SECONDS of play, then reconcile its run: the run ends as killed")),
		...trialFlags,
	},
	(flags) =>
		Option.match(flags.scene, {
			onNone: () => usage(`name a scene (${scenesHelp}), or a command: see --help`),
			onSome: (text) =>
				Effect.gen(function* () {
					const { name: family, seed } = yield* parseSeeded<Family>(text, FAMILIES, `only ${scenesHelp} scenes are played`);
					const taskName = Option.getOrUndefined(flags.task);
					const earlyGameTask = taskName === "table" || taskName === "pickaxe" ? EARLY_GAME_TASKS[taskName] : undefined;

					if (isTargetless(family) && earlyGameTask === undefined) return yield* usage(`${family} needs --task ${Object.keys(EARLY_GAME_TASKS).join("|")}`);

					if (!isTargetless(family) && taskName !== "reach") return yield* usage(`${family} needs --task reach`);

					if (Option.isSome(flags.stallSeconds) && taskName !== "reach") return yield* usage("--stall-seconds is for --task reach");

					if (Option.isSome(flags.human) && (flags.agentArgs !== "" || Option.isSome(flags.aiConfig) || Option.isSome(flags.label) || Option.isSome(flags.killAt))) {
						return yield* usage("--human runs no agent: leave --agent-args, --ai-config, --label and --kill-at out");
					}

					const kill = yield* Option.match(flags.killAt, {
						onNone: () => Effect.succeed(undefined),
						onSome: (atS) => Schema.decodeUnknownEffect(Kill)({ kind: "kill", at_s: atS }).pipe(Effect.mapError(() => new UsageError({ reason: "a kill's time is seconds of play, 0 or more" }))),
					});

					const task = earlyGameTask ?? reachTask(Option.getOrUndefined(flags.stallSeconds));
					const scene = yield* drawScene(family, seed);

					yield* onSelectedSet((site) => {
						const once = Effect.gen(function* () {
							const contestant = yield* contestantOf(site, flags);
							const stage = yield* arenaStage(site, scene, task, contestant, { seconds: Option.getOrUndefined(flags.seconds), kill });

							return yield* runTrial(site, stage, contestant);
						});

						return played(once, flags.retryRateLimited);
					});
				}),
		}),
).pipe(Command.withDescription("The live evaluator: plays a task in the real game and writes its run record (docs/LIVE_TESTS.md), and reads run records."));

const benchTasks = Command.make("tasks", {}, () =>
	Effect.forEach(BENCH_TASKS, (task) => Effect.flatMap(drawTask(task, 0), (draw) => Console.log(`${task.name.padEnd(4)} ${String(task.cap_s).padStart(4)} s  ${draw.objective}`)), { discard: true }),
).pipe(Command.withDescription("The bench tasks, their caps and objectives."));

const benchRestore = Command.make("restore", {}, () =>
	onSelectedSet((site) =>
		Effect.scoped(
			Effect.andThen(
				arenaLock(site.places.arenaLock),
				GameConnection.use(({ rcon }) => Effect.provide(takeDownTaskWorld(site.places, true), rcon)),
			),
		),
	),
).pipe(Command.withDescription("Takes down a task world a dead run left up."));

const benchTemplate = Command.make(
	"template",
	{
		task: Argument.String("task").pipe(Argument.withDescription("the task, as T3")),
		seed: Flag.Int("seed").pipe(Flag.optional, Flag.withDescription("try only this world seed (default: random seeds until one meets the criteria)")),
		name: Flag.String("as").pipe(Flag.optional, Flag.withDescription("the template's name (default the task's; another name keeps a held-out seed)")),
		tries: Flag.Int("tries").pipe(Flag.withDefault(24), Flag.withDescription("starts tried round each seed's spawn (default 24)")),
		maxSeeds: Flag.Int("max-seeds").pipe(Flag.withDefault(TEMPLATE_RUNS), Flag.withDescription(`seeds drawn before giving up (default ${TEMPLATE_RUNS})`)),
	},
	(flags) =>
		Effect.gen(function* () {
			const task = taskNamed(flags.task);

			if (task === undefined) return yield* usage(`${flags.task}: the bench tasks are ${BENCH_TASKS.map((each) => each.name).join(", ")}`);
			const seeds = Option.isSome(flags.seed) ? [flags.seed.value] : yield* Effect.all(Array.from({ length: flags.maxSeeds }, () => randomSeed));

			yield* onSelectedSet((site) =>
				Effect.scoped(
					Effect.gen(function* () {
						const server = serverDir(ROOT, site.set.serverDir);
						const root = templatesDir(server, process.env["MC_BENCH_TEMPLATES"]);

						yield* arenaLock(site.places.arenaLock);
						const { rcon } = yield* GameConnection;

						const template = yield* Effect.provide(
							Effect.gen(function* () {
								yield* takeDownTaskWorld(site.places, true);
								const paper = (yield* serverVersions).paper;

								return yield* buildTemplate({
									name: Option.getOrElse(flags.name, () => task.name),
									task: task.name,
									criteria: task.criteria,
									seeds,
									root,
									server,
									paper,
									tries: flags.tries,
									now: Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString()),
								});
							}),
							rcon,
						);

						yield* Console.log(jsonText(template));
					}),
				),
			);
		}),
).pipe(Command.withDescription("Draws seeds until one meets the task's criteria, and saves its world as the task's template."));

const bench = Command.make(
	"bench",
	{
		run: Argument.String("run").pipe(Argument.optional, Argument.withDescription("TASK:RUN_SEED, as T3:7: play one run of the task")),
		template: Flag.String("template").pipe(Flag.optional, Flag.withDescription("the template to play on (default the task's own)")),
		...trialFlags,
	},
	(flags) =>
		Option.match(flags.run, {
			onNone: () => usage("name a run (TASK:RUN_SEED) or a bench command: see bench --help"),
			onSome: (text) =>
				Effect.gen(function* () {
					const names = BENCH_TASKS.map((task) => task.name);
					const { name, seed } = yield* parseSeeded(text, names, `the bench tasks are ${names.join(", ")} (bun run liveeval bench tasks)`);
					const task = taskNamed(name);

					if (task === undefined) return yield* usage(`${name}: no such bench task`);

					if (Option.isSome(flags.human) && (flags.agentArgs !== "" || Option.isSome(flags.aiConfig) || Option.isSome(flags.label)))
						return yield* usage("--human runs no agent: leave --agent-args, --ai-config and --label out");
					const draw = yield* drawTask(task, seed);

					yield* onSelectedSet((site) =>
						Effect.gen(function* () {
							const server = serverDir(ROOT, site.set.serverDir);
							const templates = templatesDir(server, process.env["MC_BENCH_TEMPLATES"]);

							const template = yield* loadTemplate(
								Option.getOrElse(flags.template, () => task.name),
								templates,
							);

							if (template.task !== task.name) return yield* usage(`template ${template.name} was made for ${template.task}, not ${task.name}`);

							const once = Effect.gen(function* () {
								const contestant: Contestant = yield* contestantOf(site, flags);
								const stage = yield* benchStage(site, { task, seed, draw, template, templates, server }, contestant, { seconds: Option.getOrUndefined(flags.seconds) });

								return yield* runTrial(site, stage, contestant);
							});

							yield* played(once, flags.retryRateLimited);
						}),
					);
				}),
		}),
).pipe(Command.withDescription('Bench tasks on natural terrain (docs/LIVE_TESTS.md, "Bench tasks").'), Command.withSubcommands([benchTasks, benchTemplate, benchRestore, report]));

const root = liveeval.pipe(Command.withSubcommands([restore, bench, historyCommand, exportHarbor, harborCheck, codeMetricsCommand]));

/** `--set NAME` comes first and becomes LAMO_SET before any settings are read, as the Python runner took it. */
const afterSet = process.argv[2] === "--set" ? [...process.argv.slice(0, 2), ...process.argv.slice(4)] : process.argv;

/** `--agent-args "--model haiku"` is joined into one word, or the parser takes the value's `--model` for a flag of its own. */
const argv = afterSet.flatMap((word, n): string[] => (word === "--agent-args" ? [] : afterSet[n - 1] === "--agent-args" ? [`--agent-args=${word}`] : [word]));

if (process.argv[2] === "--set") process.env["LAMO_SET"] = process.argv[3] ?? "";

const stop = Deferred.makeUnsafe<void>();

const program = Command.runWith(root, { version: "0.0.0" })(argv.slice(2)).pipe(
	Effect.catchTags({
		RecordUnreadable: (error) => failWith(error.message),
		JobDirectoryTaken: (error) => failWith(error.message),
		ConfigInvalid: (error) => failWith(error.message),
		UsageError: (error) => failWith(error.message),
	}),
	Effect.provideService(Stop, Stop.of({ requested: stop })),
	Effect.provide(Sets.layer(ROOT, process.env)),
	Effect.provide(BunServices.layer),
);

const fiber = Effect.runFork(program);

/** The first Ctrl-C ends a run with the score so far and puts the world back; any other ends the process, still putting the world back. */
const onSignal = (): void => {
	if (trialRunning && Deferred.doneUnsafe(stop, Exit.void)) return;
	fiber.interruptUnsafe();
};

process.on("SIGINT", onSignal);

process.on("SIGTERM", onSignal);

fiber.addObserver((exit) => {
	process.removeListener("SIGINT", onSignal);
	process.removeListener("SIGTERM", onSignal);

	if (Exit.isFailure(exit)) {
		if (!Cause.hasInterruptsOnly(exit.cause)) console.error(Cause.pretty(exit.cause));
		process.exitCode = Cause.hasInterruptsOnly(exit.cause) ? 130 : 1;
	}
});
