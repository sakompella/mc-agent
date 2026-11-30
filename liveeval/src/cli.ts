import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Bridge } from "@lamo/tools/bridge";
import { Rcon, rconTarget } from "@lamo/tools/rcon";
import { Remote } from "@lamo/tools/remote";
import { type GameSet, Sets } from "@lamo/tools/site";
import { Cause, Clock, Console, Deferred, Effect, Exit, FileSystem, Layer, Option, Result, Schema, type Types } from "effect";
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
import { programmingAgent, type ProgrammingAgentOptions } from "./programming-agent.ts";
import { type Continuation, continuationOf } from "./continuation.ts";
import { reachTask } from "./reach.ts";
import { rescore } from "./rescore.ts";
import { jsonText } from "./run-files.ts";
import { entryFile, readLibrary } from "./library-files.ts";
import { addHandWritten, harvest, initLibrary, refine } from "./refine.ts";
import type { Edit } from "./refine-judge.ts";
import { simCheckReady, skillSimFailures, skillTypeErrors } from "./skill-checks.ts";
import { DEFAULT_LIBRARY, keepAfterRun, pinLibrary, REFINE_MODEL, refineModelLayer } from "./library.ts";
import { RECORD_FILE, readRecord, recordsIn } from "./run-records.ts";
import { arenaStage } from "./arena-stage.ts";
import { benchStage, freeStage, takeDownTaskWorld } from "./bench-stage.ts";
import type { Step } from "./cleanup-steps.ts";
import { runTrial, Stop } from "./runner.ts";
import type { Site } from "./stage.ts";
import { type LoadedSpec, loadSpec, teamPlayerSpec } from "./run-spec.ts";
import { entryOf, runTeam } from "./team.ts";
import { drawScene } from "./scene-draw.ts";
import { serverVersions, Telemetry } from "./telemetry.ts";
import { TASKS as EARLY_GAME_TASKS } from "./tasks.ts";
import { TestBots } from "./test-bots.ts";
import { placesOf, restoreWorld } from "./world-backup.ts";
import { buildTemplate, loadTemplate, randomSeed, saveTemplate, serverDir, templatesDir } from "./worlds.ts";

const ROOT = resolve(import.meta.dir, "..", "..");

const RUNS_DIR = join(ROOT, "logs", "runs");

/** First wait and cap after a run the agent's model service rate-limited; each wait doubles. */
const RATE_LIMIT_WAIT_S = [120, 900] as const;

const TEMPLATE_RUNS = 40;

/** Free play's time cap when its spec gives none. */
const FREE_PLAY_S = 600;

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

/** The set named `name` (else the selected one: `--set`, as LAMO_SET) and the real services a run on it uses. */
const onSet = <A, E, R>(name: string | undefined, program: (site: Site) => Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const sets = yield* Sets;
		const set = name === undefined ? yield* sets.selected : yield* sets.named(name);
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

let trialRunning = false;

/** Plays the attempt `once` makes, again while it is rate-limited and retries are left; the rate-limited ones stay in their run directories. Answers the last attempt's result. */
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

		return result;
	});

const restore = Command.make("restore", {}, () =>
	onSet(undefined, (site) =>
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

const rescoreCommand = Command.make(
	"rescore",
	{
		runs: Argument.String("run-dir").pipe(Argument.variadic({ min: 1 }), Argument.withDescription("run directories, each with a run.json")),
		write: Flag.Boolean("write").pipe(Flag.withDefault(false), Flag.withDescription("write rescored.json, the record by the current code, beside each run's run.json")),
	},
	({ runs, write }) =>
		Effect.gen(function* () {
			const rows = yield* rescore(runs, write);

			for (const row of rows) yield* Console.log(JSON.stringify(row));
			yield* Console.error(
				`${rows.length} runs, ${rows.filter((row) => "changed" in row && row.changed.length > 0).length} judged otherwise, ${rows.filter((row) => "error" in row).length} unreadable`,
			);
		}),
).pipe(Command.withDescription('Judges recorded runs again with the current code, one JSON line each; never changes a run\'s files (docs/LIVE_TESTS.md, "Validity").'));

/** The contestant a spec names: the person `human` plays as, or the programming agent. */
const contestantOf = (site: Site, spec: LoadedSpec, continued?: ProgrammingAgentOptions["continued"]) =>
	Effect.gen(function* () {
		const server = yield* (yield* Sets).server(site.set.name);

		return spec.human === undefined ? yield* programmingAgent({ root: ROOT, set: site.set, server, spec, continued }) : yield* human(spec.human, server);
	});

/** The stage of what the spec plays, on the set; free play goes on from `continued` when given. */
const stageOf = (site: Site, spec: LoadedSpec, contestant: Contestant, continued?: Continuation) =>
	Effect.gen(function* () {
		const kill = spec.kill_at_s === undefined ? undefined : { kind: "kill" as const, at_s: spec.kill_at_s };
		const play = spec.play;

		if (play.kind === "early_game") return yield* arenaStage(site, yield* drawScene("early_game", play.seed), EARLY_GAME_TASKS[play.task], contestant, { seconds: spec.seconds, kill });

		if (play.kind === "reach") return yield* arenaStage(site, yield* drawScene("cliff_ledge", play.seed), reachTask(play.stall_s), contestant, { seconds: spec.seconds, kill });
		const server = serverDir(ROOT, site.set.serverDir);
		const templates = templatesDir(server, process.env["MC_BENCH_TEMPLATES"]);

		if (play.kind === "free") {
			if (play.template === undefined) return yield* usage("free play needs a template (bun run liveeval bench template TASK --as NAME makes one)");
			const template = yield* loadTemplate(play.template, templates);

			return yield* freeStage(
				site,
				{ objective: play.objective, advancement: play.advancement, rules: play.rules, template, templates, server, respawnProtectionS: play.respawn_protection_s },
				contestant,
				{ seconds: spec.seconds ?? FREE_PLAY_S, kill, continued },
			);
		}

		const task = taskNamed(play.task);

		if (task === undefined) return yield* usage(`${play.task}: the bench tasks are ${BENCH_TASKS.map((each) => each.name).join(", ")}`);
		const template = yield* loadTemplate(play.template ?? task.name, templates);

		if (template.task !== task.name) return yield* usage(`template ${template.name} was made for ${template.task}, not ${task.name}`);
		const draw = yield* drawTask(task, play.seed);

		return yield* benchStage(site, { task, seed: play.seed, draw, template, templates, server, respawnProtectionS: play.respawn_protection_s }, contestant, { seconds: spec.seconds, kill });
	});

/** The step that saves the task world of the team run `spec` names as template `name` at its end (`team.save_world_as`), from the template it plays. */
const worldSaver = (site: Site, spec: LoadedSpec, name: string) =>
	Effect.gen(function* () {
		const { play } = spec;

		if (play.kind !== "free" && play.kind !== "bench") return yield* usage("only a run on a template saves its world");
		const server = serverDir(ROOT, site.set.serverDir);
		const templates = templatesDir(server, process.env["MC_BENCH_TEMPLATES"]);
		const played = play.kind === "free" ? play.template : (play.template ?? play.task);

		if (played === undefined) return yield* usage("free play needs a template");
		const from = yield* loadTemplate(played, templates);
		const now = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString());
		const step: Step<Rcon | FileSystem.FileSystem> = [`save world as ${name}`, Effect.flatMap(now, (at) => saveTemplate(from, name, templates, server, at))];

		return step;
	});

/** The team run `spec` names on the site's set: a contestant per player, each on its own set's client, and one stage, whose run directory holds the team's files. */
const teamRun = (site: Site, spec: LoadedSpec, file: string, team: NonNullable<LoadedSpec["team"]>) =>
	Effect.scoped(
		Effect.gen(function* () {
			const sets = yield* Sets;
			const server = yield* sets.server(site.set.name);
			const stage = yield* stageOf(site, spec, yield* programmingAgent({ root: ROOT, set: site.set, server, spec }));
			const teamDir = join(site.runsDir, stage.runId);

			const members = yield* Effect.forEach(team.players, (player) =>
				Effect.gen(function* () {
					const set = yield* sets.named(player.set);
					const playerSpec = yield* Effect.fromResult(teamPlayerSpec(spec, player, file));
					const contestant = yield* programmingAgent({ root: ROOT, set, server, spec: playerSpec, teamDir });
					const services = yield* Layer.build(Layer.mergeAll(Bridge.layer(set).pipe(Layer.provide(FetchHttpClient.layer)), Remote.layer(set)));

					return { set, entry: yield* entryOf(set.player, player), spec: playerSpec, contestant, services };
				}),
			);

			const saveWorld = team.save_world_as === undefined ? undefined : yield* worldSaver(site, spec, team.save_world_as);

			trialRunning = true;
			const ended = yield* runTeam(site, stage, members, spec, team.stagger_s, saveWorld);

			yield* Console.log(JSON.stringify(ended));

			if (ended.outcome === "scored") yield* keepAfterRun(spec, teamDir, ROOT);
		}),
	);

const run = Command.make(
	"run",
	{
		spec: Argument.String("spec").pipe(Argument.withDescription("the run spec, a JSON file (liveeval/specs/ has examples; docs/LIVE_TESTS.md)")),
		aiConfig: Flag.String("ai-config").pipe(Flag.optional, Flag.withDescription("the AI config file, for a spec that names none (default sandbox/ai-defaults.json)")),
	},
	(args) =>
		Effect.gen(function* () {
			const continued = yield* continuationOf(args.spec, `${ROOT}/logs/programming-runs`);

			if (continued !== undefined) {
				if (Option.isSome(args.aiConfig)) return yield* usage("a continued run keeps the AI config of the run it continues: leave --ai-config out");

				return yield* onSet(continued.spec.set, (site) =>
					Effect.gen(function* () {
						const { kill_at_s: _kill, ...spec } = continued.spec;
						const left = { ...spec, agent: { ...spec.agent, spend_cap_usd: Math.max(0, spec.agent.spend_cap_usd - continued.spentUsd) } };
						const contestant = yield* contestantOf(site, left, { from: continued.agentRun, why: continued.checkpoint.why, played_s: continued.checkpoint.played_s });
						const stage = yield* stageOf(site, spec, contestant, continued);

						return yield* runTrial(site, stage, contestant, { ...spec, seconds: stage.task.cap_s });
					}),
				);
			}

			const spec = yield* Effect.fromResult(Result.flatMap(loadSpec(args.spec, Option.getOrUndefined(args.aiConfig)), (loaded) => pinLibrary(loaded, args.spec)));

			if (spec.human !== undefined && spec.kill_at_s !== undefined) return yield* usage("a human run has no kill: leave kill_at_s out");

			const team = spec.team;

			if (team !== undefined) return yield* onSet(spec.set, (site) => teamRun(site, spec, args.spec, team));

			yield* onSet(spec.set, (site) => {
				const once = Effect.gen(function* () {
					const contestant = yield* contestantOf(site, spec);
					const stage = yield* stageOf(site, spec, contestant);

					return yield* runTrial(site, stage, contestant, { ...spec, seconds: stage.seconds });
				});

				return Effect.flatMap(played(once, spec.retry_rate_limited), (result) => (result.status === "ok" ? keepAfterRun(spec, result.run_dir, ROOT) : Effect.void));
			});
		}),
).pipe(Command.withDescription("Plays the run a spec names in the real game and writes its run record (docs/LIVE_TESTS.md)."));

const benchTasks = Command.make("tasks", {}, () =>
	Effect.forEach(BENCH_TASKS, (task) => Effect.flatMap(drawTask(task, 0), (draw) => Console.log(`${task.name.padEnd(4)} ${String(task.cap_s).padStart(4)} s  ${draw.objective}`)), { discard: true }),
).pipe(Command.withDescription("The bench tasks, their caps and objectives."));

const benchRestore = Command.make("restore", {}, () =>
	onSet(undefined, (site) =>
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
		task: Argument.String("task").pipe(Argument.withDescription("the task, as T3, or free for free play: any seed meets free play's criteria, which are none")),
		seed: Flag.Int("seed").pipe(Flag.optional, Flag.withDescription("try only this world seed (default: random seeds until one meets the criteria)")),
		name: Flag.String("as").pipe(Flag.optional, Flag.withDescription("the template's name (default the task's; another name keeps a held-out seed)")),
		tries: Flag.Int("tries").pipe(Flag.withDefault(24), Flag.withDescription("starts tried round each seed's spawn (default 24)")),
		maxSeeds: Flag.Int("max-seeds").pipe(Flag.withDefault(TEMPLATE_RUNS), Flag.withDescription(`seeds drawn before giving up (default ${TEMPLATE_RUNS})`)),
	},
	(flags) =>
		Effect.gen(function* () {
			const task = flags.task === "free" ? { name: "free", criteria: [] } : taskNamed(flags.task);

			if (task === undefined) return yield* usage(`${flags.task}: the bench tasks are ${BENCH_TASKS.map((each) => each.name).join(", ")}, and free`);
			const seeds = Option.isSome(flags.seed) ? [flags.seed.value] : yield* Effect.all(Array.from({ length: flags.maxSeeds }, () => randomSeed));

			yield* onSet(undefined, (site) =>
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

const bench = Command.make("bench", {}, () => usage("name a bench command: see bench --help")).pipe(
	Command.withDescription('Bench tasks on natural terrain (docs/LIVE_TESTS.md, "Bench tasks"); a run of one is `run SPEC`.'),
	Command.withSubcommands([benchTasks, benchTemplate, benchRestore, report]),
);

const libraryInit = Command.make("init", { repo: Argument.String("repo").pipe(Argument.withDescription("the library's git repository, made if missing")) }, ({ repo }) =>
	Effect.andThen(initLibrary(resolve(repo)), Console.log(`library ${resolve(repo)} ready`)),
).pipe(Command.withDescription("Makes a directory a library: a git repository with README.md, learnings/, skills/ and the refine log, in a first commit (ADR-0050)."));

const libraryRefine = Command.make(
	"refine",
	{
		repo: Flag.String("library").pipe(Flag.withDescription("the library's git repository")),
		runs: Argument.String("run-dir").pipe(Argument.variadic({ min: 1 }), Argument.withDescription("run directories under logs/runs: a player's run, or a team run's directory")),
		model: Flag.String("model").pipe(Flag.withDefault(REFINE_MODEL.model), Flag.withDescription(`the Claude model on the anthropic route (default ${REFINE_MODEL.model})`)),
		effort: Flag.String("effort").pipe(Flag.withDefault(REFINE_MODEL.effort), Flag.withDescription(`its effort (default ${REFINE_MODEL.effort})`)),
		dryRun: Flag.Boolean("dry-run").pipe(Flag.withDefault(false), Flag.withDescription("print the proposed edits and verdicts without changing the library")),
	},
	(flags) =>
		refine(resolve(flags.repo), flags.runs, { dryRun: flags.dryRun }).pipe(
			Effect.flatMap((refined) => Console.log(jsonText({ commit: refined.commit, runs: refined.runs, kept: refined.kept, verdicts: refined.verdicts }))),
			Effect.provide(refineModelLayer(join(ROOT, ".env"), flags.model, flags.effort)),
		),
).pipe(Command.withDescription("Refines a library from finished runs: a model proposes small edits with evidence, a script checks each, and the accepted ones become one commit (ADR-0050)."));

const libraryHarvest = Command.make(
	"harvest",
	{
		repo: Flag.String("library").pipe(Flag.withDefault(DEFAULT_LIBRARY), Flag.withDescription(`the library's git repository (default ${DEFAULT_LIBRARY})`)),
		runs: Argument.String("run-dir").pipe(Argument.variadic({ min: 1 }), Argument.withDescription("run directories under logs/runs: a player's run, or a team run's directory")),
	},
	(flags) => Effect.flatMap(harvest(resolve(flags.repo), flags.runs), (harvested) => Console.log(jsonText(harvested))),
).pipe(
	Command.withDescription(
		"Keeps what finished runs' agents left for later runs (/work/skills, /work/notes, a team's tools, notes and homes) in a library as candidates, as every run does when it ends (ADR-0050).",
	),
);

const libraryAdd = Command.make(
	"add",
	{
		repo: Flag.String("library").pipe(Flag.withDescription("the library's git repository")),
		path: Argument.String("path").pipe(Argument.withDescription("the file in the library: learnings/NAME.md or skills/NAME.ts")),
		file: Argument.String("file").pipe(Argument.withDescription("a file holding its body: the note, or the program")),
		description: Flag.String("description").pipe(Flag.withDescription("one line: what it is for")),
		run: Flag.String("run").pipe(Flag.optional, Flag.withDescription("a skill's command line, as `bun run /library/skills/NAME.ts ARGS`")),
		prints: Flag.String("prints").pipe(Flag.optional, Flag.withDescription("one line: what a skill prints")),
	},
	(flags) =>
		Effect.gen(function* () {
			const repo = resolve(flags.repo);
			const content = yield* Effect.sync(() => readFileSync(resolve(flags.file), "utf8"));
			const op = readLibrary(repo).some((entry) => entry.path === flags.path) ? "update" : "add";

			const edit: Types.Mutable<Edit> = { op, path: flags.path, description: flags.description, content, evidence: [], reason: "hand-written" };

			if (Option.isSome(flags.run)) edit.run = flags.run.value;

			if (Option.isSome(flags.prints)) edit.prints = flags.prints.value;
			const commit = yield* addHandWritten(repo, edit);

			yield* Console.log(`${op} (hand-written) ${flags.path}: ${commit}`);
		}),
).pipe(Command.withDescription("Adds a hand-written learning or skill to a library, checked as the refine step's edits are but needing no evidence, and marked hand-written (ADR-0050)."));

const libraryCheck = Command.make("check", { repo: Flag.String("library").pipe(Flag.withDescription("the library's git repository")) }, ({ repo }) =>
	Effect.gen(function* () {
		yield* simCheckReady;

		const failures = readLibrary(resolve(repo)).flatMap((entry) => {
			if (!entry.path.endsWith(".ts") || entry.retired !== null) return [];
			const errors = skillTypeErrors(entryFile(entry));
			const broken = errors === "" ? skillSimFailures(entryFile(entry)) : "";

			return errors === "" && broken === "" ? [] : [`${entry.path}\n${errors === "" ? `broken in the game simulator: ${broken}` : errors}`];
		});

		yield* Console.log(failures.length === 0 ? "every current skill type-checks against this checkout's SDK and is not broken in the game simulator" : failures.join("\n\n"));

		if (failures.length > 0) return yield* usage(`${failures.length} skills fail the check`);
	}),
).pipe(
	Command.withDescription(
		"Type-checks every current skill of a library against this checkout's SDK and runs it in the game simulator, as the refine step checks an edit (ADR-0050). Run it after an SDK change.",
	),
);

const library = Command.make("library", {}, () => usage("name a library command: see library --help")).pipe(
	Command.withDescription('The library of notes and programs a run may start with at /library (ADR-0050, RUNBOOK.md, "Library").'),
	Command.withSubcommands([libraryInit, libraryHarvest, libraryRefine, libraryAdd, libraryCheck]),
);

const liveeval = Command.make("liveeval", {}, () => usage("name a command: see --help")).pipe(
	Command.withDescription("The live evaluator: plays the run a spec names in the real game and writes its run record (docs/LIVE_TESTS.md), and reads run records."),
);

const root = liveeval.pipe(Command.withSubcommands([run, restore, bench, library, historyCommand, rescoreCommand, exportHarbor, harborCheck, codeMetricsCommand]));

/** `--set NAME` comes first and becomes LAMO_SET before any settings are read, for the commands that act on a set; a run's spec names its own. */
const argv = process.argv[2] === "--set" ? [...process.argv.slice(0, 2), ...process.argv.slice(4)] : process.argv;

if (process.argv[2] === "--set") process.env["LAMO_SET"] = process.argv[3] ?? "";

const stop = Deferred.makeUnsafe<void>();

const program = Command.runWith(root, { version: "0.0.0" })(argv.slice(2)).pipe(
	Effect.catchTags({
		RecordUnreadable: (error) => failWith(error.message),
		JobDirectoryTaken: (error) => failWith(error.message),
		ConfigInvalid: (error) => failWith(error.message),
		UsageError: (error) => failWith(error.message),
		SpecInvalid: (error) => failWith(error.message),
		RefineFailed: (error) => failWith(error.message),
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
