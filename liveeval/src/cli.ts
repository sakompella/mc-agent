import { join, resolve } from "node:path";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { benchReport } from "./bench-report.ts";
import { agentRunMetrics } from "./code-metrics.ts";
import { exportJob, HARBOR_VERSION } from "./harbor-export.ts";
import { history, tasks } from "./history.ts";
import { RECORD_FILE, readRecord, recordsIn } from "./run-records.ts";

const ROOT = resolve(import.meta.dir, "..", "..");

const RUNS_DIR = join(ROOT, "logs", "runs");

const failWith = (message: string) =>
	Console.error(message).pipe(
		Effect.andThen(
			Effect.sync(() => {
				process.exitCode = 1;
			}),
		),
	);

const historyCommand = Command.make(
	"history",
	{
		task: Argument.String("task").pipe(Argument.optional, Argument.withDescription("a task id, as early_game-3/pickaxe; without it, every task with run records")),
		runs: Flag.String("runs").pipe(Flag.withDefault(RUNS_DIR), Flag.withDescription("the runs directory")),
	},
	({ task, runs }) =>
		recordsIn(runs).pipe(
			Effect.flatMap((records) => Console.log(Option.match(task, { onNone: () => tasks(records), onSome: (id) => history(id, records) }))),
		),
).pipe(Command.withDescription("A task's runs by task version, agent version and trial description, or every task with run records."));

const report = Command.make(
	"report",
	{ runs: Argument.String("run-dir").pipe(Argument.variadic({ min: 1 }), Argument.withDescription("bench run directories, each with a run.json")) },
	({ runs }) =>
		Effect.forEach(runs, (runDir) => readRecord(join(runDir, RECORD_FILE))).pipe(Effect.flatMap((records) => Console.log(JSON.stringify(benchReport(records), null, 2)))),
).pipe(Command.withDescription("Success rate, censored time and peak rate per task and condition, counting failed and invalid attempts."));

const bench = Command.make("bench").pipe(Command.withDescription("Bench task readers; the runner is python -m liveeval bench."), Command.withSubcommands([report]));

const exportHarbor = Command.make(
	"export-harbor",
	{
		runs: Argument.String("run-dir").pipe(Argument.variadic({ min: 1 }), Argument.withDescription("run directories, each with a run.json")),
		out: Flag.String("out").pipe(Flag.withDescription("the Harbor job directory to write, new or written by this command before; its name is the job's")),
		includeRaw: Flag.Boolean("include-raw").pipe(Flag.withDefault(false), Flag.withDescription("also copy the agent's own logs into agent/; they are not built from an allow-list, only scrubbed, so read them before sharing")),
	},
	({ runs, out, includeRaw }) =>
		Effect.gen(function* () {
			const skipped = yield* exportJob(runs, out, includeRaw, ROOT, process.env);

			for (const [runDir, reason] of skipped) yield* Console.error(`skip   ${runDir.split("/").filter((part) => part !== "").at(-1) ?? runDir}: ${reason}`);
			const count = runs.length - skipped.size;
			yield* Console.log(`${count} exported to ${out}, ${skipped.size} skipped${includeRaw && count > 0 ? " (agent logs copied raw, only scrubbed)" : ""}`);

			if (count === 0) process.exitCode = 1;
		}),
).pipe(Command.withDescription("The runs as one Harbor job, a trial per run (docs/LOGS.md, \"Harbor export\")."));

const harborCheck = Command.make(
	"harbor-check",
	{
		job: Argument.String("job-dir").pipe(Argument.withDescription("a job directory export-harbor wrote")),
		python: Flag.String("python").pipe(Flag.optional, Flag.withDescription(`an interpreter that has harbor==${HARBOR_VERSION}; without it, uv runs one`)),
	},
	({ job, python }) =>
		Effect.promise(async () => {
			const script = join(ROOT, "liveeval", "harbor_check.py");
			const command = Option.match(python, { onNone: () => ["uv", "run", "--no-project", "--with", `harbor==${HARBOR_VERSION}`, "python", script, job], onSome: (interpreter) => [interpreter, script, job] });
			const checked = Bun.spawn(command, { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, HARBOR_TELEMETRY: "off" } });
			process.exitCode = await checked.exited;
		}),
).pipe(Command.withDescription("Checks a Harbor job directory with Harbor's own models, stats and viewer API; exits 1 on a problem."));

const codeMetricsCommand = Command.make(
	"code-metrics",
	{ run: Argument.String("agent-run-dir").pipe(Argument.withDescription("a programming agent's run directory, with control/trace.jsonl and records/workspace")) },
	({ run }) => agentRunMetrics(run).pipe(Effect.flatMap((metrics) => Console.log(JSON.stringify(metrics, null, 2)))),
).pipe(Command.withDescription("What the agent's code did in one run (docs/LIVE_TESTS.md, \"Code metrics\")."));

const liveeval = Command.make("liveeval").pipe(
	Command.withDescription("The live evaluator's readers. The runners are python -m liveeval."),
	Command.withSubcommands([historyCommand, bench, exportHarbor, harborCheck, codeMetricsCommand]),
);

Command.run(liveeval, { version: "0.0.0" }).pipe(
	Effect.catchTags({
		RecordUnreadable: (error) => failWith(error.message),
		JobDirectoryTaken: (error) => failWith(error.message),
		ConfigInvalid: (error) => failWith(error.message),
	}),
	Effect.provide(BunServices.layer),
	BunRuntime.runMain,
);
