import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { benchReport } from "@lamo/liveeval/bench-report";
import { agentRunMetrics } from "@lamo/liveeval/code-metrics";
import { exportJob } from "@lamo/liveeval/harbor-export";
import { history, tasks } from "@lamo/liveeval/history";
import { comparison, RunRecord, taskVersion } from "@lamo/liveeval/run-record";
import { RECORD_FILE, readRecord, recordsIn } from "@lamo/liveeval/run-records";
import { Effect, FileSystem, Option, Predicate, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import { type Difference, diff, isFields, type Json } from "./diff.ts";
import { conclude, type Findings, knownFile, roots } from "./report.ts";

const REPO = new URL("../../../", import.meta.url).pathname;

/** The last commit with the Python readers that #184 replaced. */
export const PYTHON_READERS = "ebcbb9e";

/** The Python readers of `sys.argv[1]` (a checkout), reading set settings from `sys.argv[2]`, as JSON. An error is `{"error": its class}`. */
const PYTHON = `
import json, sys
from pathlib import Path
checkout, settings, command, *args = sys.argv[1:]
sys.path[:0] = [checkout, str(Path(checkout) / "tools")]
import site_env
site_env.ROOT = Path(settings)
site_env.SITE_ENV, site_env.SETS_DIR = site_env.ROOT / "run" / "site.env", site_env.ROOT / "run" / "sets"
from liveeval import bench, code_metrics, harbor_export, programming_agent, run_record

def each(paths, read):
    out = {}
    for path in map(Path, paths):
        try:
            out[path.name] = read(path)
        except Exception as error:
            out[path.name] = {"error": type(error).__name__}
    return out

def per_run(path):
    record = run_record.load(path / "run.json")
    task = record["task"]
    version = None if task["family"] == "bench" else run_record.task_version(task["scene_digest"], task["objective"], task["cap_s"])
    return {"comparison": run_record.comparison(record.get("description")), "task_version": version}

def history(runs_dir):
    runs = run_record.records(Path(runs_dir))
    return {"tasks": run_record.tasks(runs).split("\\n"), "history": {task: run_record.history(task, runs).split("\\n") for task in sorted({run["task"]["id"] for run in runs})}}

def export(out, raw, *dirs):
    return {Path(run_dir).name: reason for run_dir, reason in harbor_export.export([Path(run_dir) for run_dir in dirs], Path(out), raw == "raw").items()}

commands = {
    "runs": lambda *dirs: each(dirs, per_run),
    "code": lambda *dirs: each(dirs, lambda path: code_metrics.of_run(programming_agent.json_lines(path / "control" / "trace.jsonl"), path / "records" / "workspace")),
    "history": history,
    "bench-report": lambda *dirs: bench.report([run_record.load(Path(run_dir) / "run.json") for run_dir in dirs]),
    "export-harbor": export,
}
print(json.dumps(commands[command](*args)))
`;

class PythonFailed extends Schema.TaggedError<PythonFailed>()("PythonFailed", { command: Schema.String, stderr: Schema.String }) {
	override get message(): string {
		return `the Python readers failed on ${this.command}: ${this.stderr}`;
	}
}

const python = (checkout: string, settings: string, command: string, args: ReadonlyArray<string>) =>
	Effect.tryPromise({
		try: async () => {
			const child = Bun.spawn(["python3", "-c", PYTHON, checkout, settings, command, ...args], { stdout: "pipe", stderr: "pipe" });
			const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);

			if (code !== 0) throw new Error(err.trim().split("\n").at(-1) ?? `exit ${code}`);

			const parsed: Json = JSON.parse(out);

			return parsed;
		},
		catch: (error) => new PythonFailed({ command, stderr: String(error) }),
	});

/** A checkout of the Python readers at `revision`: what they import (`liveeval/`, `tools/`, `sandbox/`), from `git archive`, removed with the scope. */
const pythonCheckout = (revision: string) =>
	Effect.acquireRelease(
		Effect.tryPromise({
			try: async () => {
				const directory = await mkdtemp(join(tmpdir(), "compare-readers-"));
				const archive = Bun.spawn(["git", "-C", REPO, "archive", revision, "liveeval", "tools", "sandbox"], { stdout: "pipe", stderr: "inherit" });
				const unpack = Bun.spawn(["tar", "-x", "-C", directory], { stdin: archive.stdout, stderr: "inherit" });

				if ((await archive.exited) !== 0 || (await unpack.exited) !== 0) throw new Error(`git archive ${revision} failed`);

				return directory;
			},
			catch: (error) => new PythonFailed({ command: `git archive ${revision}`, stderr: String(error) }),
		}),
		(directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
	);

const failure = (error: { readonly _tag: string }): Json => ({ error: error._tag });

const errorOf = (value: Json): string | undefined => {
	const decoded = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.String }))(value);

	return Option.isSome(decoded) ? decoded.value.error : undefined;
};

/** Both sides fail on a run: the TypeScript tags and the Python classes differ by name, so only failing on one side is a difference. */
const sameFailure = (old: Json, now: Json): boolean => errorOf(old) !== undefined && errorOf(now) !== undefined;

const deltas = (run: string, prefix: string, old: Json, now: Json): ReadonlyArray<Difference> => (sameFailure(old, now) ? [] : diff(old, now, prefix, false).map((delta) => ({ ...delta, run })));

const subdirectories = (directory: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const entries = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
		const paths = entries.toSorted().map((entry) => join(directory, entry));

		return yield* Effect.filter(paths, (path) =>
			fs.stat(path).pipe(
				Effect.map((info) => info.type === "Directory"),
				Effect.orElseSucceed(() => false),
			),
		);
	});

const holding = (directories: ReadonlyArray<string>, file: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		return yield* Effect.filter(directories, (directory) => fs.exists(join(directory, file)).pipe(Effect.orElseSucceed(() => false)));
	});

const fields = (value: Json): Schema.JsonObject => (isFields(value) ? value : {});

const encodeRecord = Schema.encodeSync(RunRecord);

/** Each run's record read back (decoded, then encoded, against the file), its trial comparison and its recomputed task version. */
const perRun = (runDirs: ReadonlyArray<string>, old: Json) =>
	Effect.forEach(runDirs, (runDir) =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const run = basename(runDir);
			const path = join(runDir, RECORD_FILE);
			const file: Json = JSON.parse(yield* fs.readFileString(path));
			const read = yield* readRecord(path).pipe(Effect.option);

			if (Option.isNone(read)) return [{ run, path: "run.json#/unreadable", old: Option.some(file), new: Option.none() }];
			const record = read.value;
			const encoded: Json = JSON.parse(JSON.stringify(encodeRecord(record), (_key, value: Json) => (Predicate.isBigInt(value) ? Number(value) : value)));
			const task = record.task;
			const now: Json = { comparison: comparison(record.description), task_version: task.family === "bench" ? null : taskVersion(task.scene_digest, task.objective, task.cap_s, 0) };

			return [...diff(file, encoded, "run.json#", false).map((delta) => ({ ...delta, run })), ...deltas(run, "digests#", fields(old)[run] ?? null, now)];
		}).pipe(Effect.orDie),
	).pipe(Effect.map((all) => all.flat()));

const perAgentRun = (agentDirs: ReadonlyArray<string>, old: Json) =>
	Effect.forEach(agentDirs, (agentDir) =>
		agentRunMetrics(agentDir).pipe(
			Effect.map((metrics): Json => metrics),
			Effect.catch((error) => Effect.succeed(failure(error))),
			Effect.map((now) => deltas(basename(agentDir), "code-metrics#", fields(old)[basename(agentDir)] ?? null, now)),
		),
	).pipe(Effect.map((all) => all.flat()));

const historyOf = (runsDir: string) =>
	recordsIn(runsDir).pipe(
		Effect.map((records): Json => ({
			tasks: tasks(records).split("\n"),
			history: Object.fromEntries([...new Set(records.map((record) => record.task.id))].toSorted().map((task) => [task, history(task, records).split("\n")])),
		})),
		Effect.catch((error) => Effect.succeed(failure(error))),
	);

const benchOf = (runDirs: ReadonlyArray<string>) =>
	Effect.forEach(runDirs, (runDir) => readRecord(join(runDir, RECORD_FILE))).pipe(
		Effect.map((records): Json => JSON.parse(JSON.stringify(benchReport(records)))),
		Effect.catch((error) => Effect.succeed(failure(error))),
	);

/** Every file below `directory`, as its lines: Harbor's models tell `1` from `1.0`, so the export is compared as text. */
const tree = (directory: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const entries = yield* fs.readDirectory(directory, { recursive: true }).pipe(Effect.orElseSucceed(() => []));

		const files = yield* Effect.filter(entries, (entry) =>
			fs.stat(join(directory, entry)).pipe(
				Effect.map((info) => info.type === "File"),
				Effect.orElseSucceed(() => false),
			),
		);

		const read = yield* Effect.forEach(files.toSorted(), (entry) =>
			fs.readFileString(join(directory, entry)).pipe(
				Effect.map((text): readonly [string, Json] => [entry, text.split("\n")]),
				Effect.orDie,
			),
		);

		return new Map(read);
	});

const JOB = "job";

/** Both exports of the same runs, file by file. A difference's run is the trial directory it is in. */
const exportOf = (checkout: string, settings: string, runDirs: ReadonlyArray<string>, raw: boolean) =>
	Effect.scoped(
		Effect.gen(function* () {
			const parent = yield* Effect.acquireRelease(
				Effect.promise(() => mkdtemp(join(tmpdir(), "compare-harbor-"))),
				(made) => Effect.promise(() => rm(made, { recursive: true, force: true })),
			);

			const [oldJob, newJob] = [join(parent, "old", JOB), join(parent, "new", JOB)];
			const oldSkipped = yield* python(checkout, settings, "export-harbor", [oldJob, raw ? "raw" : "plain", ...runDirs]);
			const newSkipped = yield* exportJob(runDirs, newJob, raw, settings, process.env).pipe(Effect.orDie);
			const mode = raw ? "export-harbor --include-raw" : "export-harbor";
			const skippedRuns = (skipped: Json) => Object.keys(fields(skipped)).toSorted();
			const skips = diff(skippedRuns(oldSkipped), [...newSkipped.keys()].map((runDir) => basename(runDir)).toSorted(), `${mode} skipped#`, false).map((delta) => ({ ...delta, run: "-" }));
			const [before, after] = [yield* tree(oldJob), yield* tree(newJob)];
			const files = [...new Set([...before.keys(), ...after.keys()])].toSorted();

			const differences = files.flatMap((file) => {
				const [was, is] = [before.get(file), after.get(file)];
				const run = file.includes("/") ? (file.split("/")[0] ?? "-") : "-";
				const path = `${mode} ${file.includes("/") ? file.split("/").slice(1).join("/") : file}#`;

				if (was === undefined || is === undefined)
					return [{ run, path: `${path}/file`, old: Option.fromUndefinedOr(was === undefined ? undefined : "present"), new: Option.fromUndefinedOr(is === undefined ? undefined : "present") }];

				return diff(was, is, path, false).map((delta) => ({ ...delta, run }));
			});

			return { files: files.length, differences: [...skips, ...differences] };
		}),
	);

const compareRoot = (logs: string, checkout: string, settings: string) =>
	Effect.gen(function* () {
		const runDirs = yield* subdirectories(join(logs, "runs"));
		const recorded = yield* holding(runDirs, RECORD_FILE);
		const agentDirs = yield* holding(yield* subdirectories(join(logs, "programming-runs")), join("control", "trace.jsonl"));

		const [oldRuns, oldCode, oldHistory, oldBench] = yield* Effect.all(
			[
				python(checkout, settings, "runs", recorded),
				python(checkout, settings, "code", agentDirs),
				python(checkout, settings, "history", [join(logs, "runs")]),
				python(checkout, settings, "bench-report", recorded),
			],
			{ concurrency: 4 },
		);

		const runs = yield* perRun(recorded, oldRuns);
		const code = yield* perAgentRun(agentDirs, oldCode);
		const historyDiff = deltas("-", "history#", oldHistory, yield* historyOf(join(logs, "runs")));
		const benchDiff = deltas("-", "bench report#", oldBench, yield* benchOf(recorded));
		const plain = yield* exportOf(checkout, settings, runDirs, false);
		const raw = yield* exportOf(checkout, settings, runDirs, true);
		const compared = recorded.length * 2 + agentDirs.length + 2 + plain.files + raw.files;

		return {
			root: logs,
			requests: compared,
			statuses: `${recorded.length} records, ${agentDirs.length} agent runs, ${plain.files + raw.files} exported files`,
			differences: [...runs, ...code, ...historyDiff, ...benchDiff, ...plain.differences, ...raw.differences],
		} satisfies Findings;
	});

export const readers = Command.make(
	"readers",
	{
		roots,
		known: knownFile,
		python: Flag.String("python").pipe(
			Flag.optional,
			Flag.withDescription(`a checkout with the Python readers (default: liveeval/ and tools/ of ${PYTHON_READERS}, unpacked to a temporary directory)`),
		),
		settings: Flag.String("settings").pipe(Flag.withDefault(REPO), Flag.withDescription("the checkout whose run/site.env and run/sets/ name the hosts the Harbor export scrubs")),
	},
	(flags) =>
		Effect.scoped(
			Effect.gen(function* () {
				const checkout = yield* Option.match(flags.python, { onNone: () => pythonCheckout(PYTHON_READERS), onSome: Effect.succeed });
				const all = yield* Effect.forEach(flags.roots, (logs) => compareRoot(logs, checkout, flags.settings));

				return yield* conclude(flags.known, all);
			}),
		),
);
