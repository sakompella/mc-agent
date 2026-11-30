import { basename, join, resolve } from "node:path";
import { Effect, FileSystem, Schema } from "effect";
import type { Environment } from "@lamo/tools/site";
import { fieldOf, isFields, type PythonFields, type PythonJson } from "@lamo/core/json";
import { parsePython, pythonDumps } from "@lamo/core/python-json";
import { byCodePoint } from "@lamo/core/python-text";
import { IDS, isValid, jobStats, trialResult, uuid5 } from "./harbor-results.ts";
import { knownHosts, scrubber } from "./harbor-scrub.ts";
import { exported } from "./harbor-shown.ts";
import type { RunRecord } from "./run-record.ts";
import { RECORD_FILE, readRecord, RecordUnreadable } from "./run-records.ts";

/** The Harbor release the export is checked against (`liveeval harbor-check`). */
export const HARBOR_VERSION = "0.24.0";

/** In a job directory this command wrote, which it may therefore replace whole. */
export const MARK = ".liveeval-harbor-export";

const RECORD = "record.json";

const RAW_LOGS = ["agent_manifest", "trace", "conversation", "papercuts", "rate_limits"];

/** Python's `json.dumps(value, indent=2)` text, so `scrub` reads the same text. */
export const jsonText = (value: PythonJson): string => `${pythonDumps(value, { indent: 2 })}\n`;

export class JobDirectoryTaken extends Schema.TaggedError<JobDirectoryTaken>()("JobDirectoryTaken", { path: Schema.String }) {
	override get message(): string {
		return `${this.path} is not empty and is not a job export-harbor wrote; give a new or empty directory`;
	}
}

interface Trial {
	readonly runDir: string;
	readonly record: RunRecord;
	readonly source: PythonFields;
}

const writeTrial = (trial: Trial, jobDir: string, jobId: string, includeRaw: boolean, scrub: (text: string) => string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const shown = exported(trial.record, trial.source, includeRaw);
		const trialDir = join(jobDir, String(fieldOf(shown["trial"], "run_id")));
		const writeText = (path: string, text: string) => fs.writeFileString(path, scrub(text));
		const writeJson = (path: string, value: PythonJson) => writeText(path, jsonText(value));

		for (const part of ["agent", "verifier", "artifacts"]) {
			if (yield* fs.exists(join(trialDir, part))) return yield* new RecordUnreadable({ path: join(trialDir, part), reason: "FileExistsError: another run has this run id" });
			yield* fs.makeDirectory(join(trialDir, part), { recursive: true });
		}

		const result = trialResult(shown, basename(jobDir), jobId);

		if (includeRaw) {
			for (const name of RAW_LOGS) {
				const file = trial.record.files[name];

				if (file === undefined) continue;
				const path = join(trial.runDir, file);
				const bytes = yield* fs.readFile(path);
				yield* writeText(join(trialDir, "agent", basename(path)), new TextDecoder().decode(bytes));
			}
		}

		if (isValid(shown)) yield* writeJson(join(trialDir, "verifier", "reward.json"), fieldOf(shown["verifier"], "rewards") ?? null);

		if (shown["outcome"] === "scored") yield* writeJson(join(trialDir, "verifier", "test-stdout.txt"), { verifier: shown["verifier"] ?? null, validity: shown["validity"] ?? null });
		yield* writeJson(join(trialDir, "artifacts", RECORD), shown);
		yield* writeJson(join(trialDir, "artifacts", "manifest.json"), [{ source: RECORD_FILE, destination: RECORD, type: "file", status: "ok" }]);
		yield* writeJson(join(trialDir, "config.json"), result["config"] ?? null);
		yield* writeJson(join(trialDir, "result.json"), result);

		return result;
	});

/** First-seen distinct values, compared by their JSON text. */
const distinct = (values: ReadonlyArray<PythonJson>): PythonJson[] => [...new Map(values.map((value) => [jsonText(value), value])).values()];

/** Why each run directory was not exported. */
export type Skipped = ReadonlyMap<string, string>;

/**
 * Writes the job directory `jobDir` from the runs' records, replacing a job this command wrote there before, and returns the runs it could not export, with the reason. A
 * directory that holds anything else is refused. `checkout` is where the set settings are, whose hosts `scrub` replaces.
 */
export const exportJob = (runDirs: ReadonlyArray<string>, jobDir: string, includeRaw: boolean, checkout: string, environment: Environment) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const present = yield* fs.exists(jobDir);

		if (present && (yield* fs.readDirectory(jobDir)).length > 0 && !(yield* fs.exists(join(jobDir, MARK)))) return yield* new JobDirectoryTaken({ path: jobDir });
		const skipped = new Map<string, string>();
		const trials: Trial[] = [];
		const seen = new Set<string>();

		for (const runDir of runDirs) {
			// A run named twice (overlapping globs) is one trial, so the job id stays that of its runs.
			if (seen.has(resolve(runDir))) continue;

			seen.add(resolve(runDir));
			const path = join(runDir, RECORD_FILE);

			if (!(yield* fs.exists(path))) {
				skipped.set(runDir, `no ${RECORD_FILE}`);
				continue;
			}

			yield* Effect.all([readRecord(path), fs.readFileString(path).pipe(Effect.map(parsePython))]).pipe(
				Effect.match({
					onFailure: (error) => skipped.set(runDir, error.message),
					onSuccess: ([record, source]) => trials.push({ runDir, record, source: isFields(source) ? source : {} }),
				}),
			);
		}

		if (trials.length === 0) return skipped;
		const scrub = scrubber(yield* knownHosts(checkout, environment));
		yield* fs.remove(jobDir, { recursive: true, force: true });
		yield* fs.makeDirectory(jobDir, { recursive: true });
		yield* fs.writeFileString(join(jobDir, MARK), "");

		const jobId = uuid5(
			IDS,
			trials
				.map((trial) => trial.record.trial.run_id)
				.toSorted(byCodePoint)
				.join(" "),
		);

		const results: PythonFields[] = [];

		for (const trial of trials) {
			yield* writeTrial(trial, jobDir, jobId, includeRaw, scrub).pipe(
				Effect.match({
					onFailure: (error) => skipped.set(trial.runDir, error.message),
					onSuccess: (result) => results.push(result),
				}),
			);
		}

		if (results.length === 0) return skipped;
		const configs = results.map((result) => result["config"]);
		const writeJson = (name: string, value: PythonJson) => fs.writeFileString(join(jobDir, name), scrub(jsonText(value)));
		yield* writeJson("config.json", {
			job_name: basename(jobDir),
			jobs_dir: ".",
			environment: configs.every((config) => fieldOf(fieldOf(config, "environment"), "type") === "podman") ? { type: "podman" } : { kwargs: { note: "per trial" } },
			agents: distinct(configs.map((config) => ({ name: fieldOf(fieldOf(config, "agent"), "name") ?? null, model_name: fieldOf(fieldOf(config, "agent"), "model_name") ?? null }))),
			tasks: distinct(configs.map((config) => fieldOf(config, "task") ?? null)),
		});
		const starts = results.map((result) => String(result["started_at"])).toSorted(byCodePoint);
		const ends = results.map((result) => String(result["finished_at"])).toSorted(byCodePoint);
		yield* writeJson("result.json", { id: jobId, started_at: starts[0] ?? null, finished_at: ends.at(-1) ?? null, n_total_trials: results.length, stats: jobStats(results) });

		return skipped;
	});
