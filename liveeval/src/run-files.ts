import { hostname } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { Effect, FileSystem, Predicate, Schema, type Types } from "effect";
import { parseRecordedManifest, type RecordedManifest } from "../../sandbox/src/records.ts";
import { RunFailed, writeAtomic } from "./world-backup.ts";
import {
	agentVersion,
	type ClientReady,
	type Description,
	type ManifestCode,
	Described,
	type RecordJson,
	RunRecord,
	ResultRow,
	SCHEMA_VERSION,
	type Segment,
	Verifier as VerifierSection,
} from "./run-record.ts";

export const RECORD = "run.json";

/** `result(record)`, written beside a scored record. */
export const RESULT = "result.json";

/** The run's `verifier` section, written once play ends and before the agent's records are read, so a run whose records then fail keeps its score for `rescore` (#258). */
export const VERIFIER = "verifier.json";

/** The record `liveeval rescore --write` makes for a run with the current code, beside the run's own, which it never changes. */
export const RESCORED = "rescored.json";

/** The trial description, written before the attempt and again once the agent's manifest is read; the record copies it. */
export const DESCRIPTION = "description.json";

/** The run's spec as it was played: a spec `liveeval run` takes again. */
export const SPEC = "spec.json";

/** The spec the programming agent was given: the run's, playing the drawn objective for the run's time cap. */
export const AGENT_SPEC = "agent-spec.json";

export const CLIENT_FRAMES_DIR = "client-frames";

/** The directory with a run's server telemetry (`server.jsonl`): for a team player, its team run's (`teamRun`, the verifier's `bench.team_run`) beside `runDir`; else `runDir`. */
export const serverDirOf = (runDir: string, teamRun: string | null | undefined): string => (teamRun === undefined || teamRun === null ? runDir : join(dirname(resolve(runDir)), teamRun));

const CLIENT_FRAMES = `${CLIENT_FRAMES_DIR}/index.jsonl`;

/** Pointer name: path below the agent's run directory (docs/LOGS.md, "Programming agent runs"). */
export const AGENT_FILES = {
	agent_manifest: "records/manifest.json",
	trace: "control/trace.jsonl",
	conversation: "records/conversation.txt",
	session: "records/session.sqlite",
	bash: "records/bash",
	blobs: "records/blobs",
	papercuts: "records/papercut.jsonl",
	rate_limits: "records/rate-limits.jsonl",
	workspace: "records/workspace",
} as const;

/** What to do when a guarded client setting changed. */
export const CLIENT_OPTIONS_RESTORE =
	"Stop the set's client, rebuild its instance (tools/src/setup-instances.ts rewrites options.txt from the template) and start it again. " +
	"If the new GUI scale or key binds are meant, delete run/client/NAME/options.baseline.txt so the next run stores them.";

export type Record = typeof RunRecord.Type;

export type Scored = Extract<Record, { readonly outcome: "scored" }>;

export type Task = Record["task"];

export type Agent = Record["agent"];

export type AgentSettings = NonNullable<Description["agent"]>;

export type Usage = NonNullable<Scored["usage"]>;

export type Verifier = Scored["verifier"];

export type Validity = Scored["validity"];

export const UNKNOWN_SERVER: Description["server"] = { paper: null, telemetry_plugin: null, telemetry_plugin_sha256: null };

export const UNKNOWN_CLIENT: Description["client"] = { machine: null, minecraft: null, mod: null, mod_sha256: null, renderer: null, frame: null, fov: null, gamma: null };

/** How a manifest that does not parse fails the run, then its path and where it breaks the schema. */
export const MANIFEST_UNREADABLE = "manifest unreadable";

/**
 * The agent's manifest at `path`, read with the sandbox's own parser; null before the agent wrote one. A manifest this revision does not read
 * fails the run as unreadable, never as a run without an outcome (#258).
 */
export const readAgentManifest = (path: string): Effect.Effect<RecordedManifest | null, RunFailed, FileSystem.FileSystem> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		if (!(yield* fs.exists(path))) return null;
		const parsed = parseRecordedManifest(yield* fs.readFileString(path));

		if (parsed.isErr()) return yield* new RunFailed({ reason: `${MANIFEST_UNREADABLE}: ${path}: ${parsed.error.message}` });

		return parsed.value;
	}).pipe(Effect.catchTag("PlatformError", (error) => Effect.fail(new RunFailed({ reason: `${MANIFEST_UNREADABLE}: ${path}: ${error.message}` }))));

const modelsOf = (manifest: RecordedManifest): globalThis.Record<string, string> =>
	Object.fromEntries(
		Object.entries(manifest.models).map(([alias, model]) => [alias, `${model.route}/${model.model}${model.effort === undefined || model.effort === "medium" ? "" : `@${model.effort}`}`]),
	);

/** Who played: for an agent, the code, models and switches its manifest names, if it got as far as writing one. */
export const agentRecord = (options: {
	readonly name: Agent["name"];
	readonly label: string;
	readonly cmd: ReadonlyArray<string>;
	readonly args: ReadonlyArray<string>;
	readonly sourceFrameSize: Agent["source_frame_size"];
	readonly agentDir: string | null;
	/** Null before the agent wrote one. */
	readonly manifest: RecordedManifest | null;
}): Agent => {
	const code: ManifestCode = options.manifest?.code ?? { commit: null, dirty: null };

	return {
		name: options.name,
		label: options.label,
		version: agentVersion(code),
		commit: code.commit,
		dirty: code.dirty,
		diff_sha256: code.diffSha256 ?? null,
		untracked_sha256: code.untrackedSha256 ?? null,
		models: options.manifest === null ? {} : modelsOf(options.manifest),
		switches: options.manifest?.switches ?? {},
		source_frame_size: options.sourceFrameSize,
		cmd: options.cmd,
		args: options.args,
		run_dir: options.agentDir,
	};
};

/** The agent's settings for the trial description; `compaction` only when the run's spec set compaction settings of its own (thresholds, summary prompt). */
export const agentSettings = (manifest: RecordedManifest | null, args: ReadonlyArray<string>): AgentSettings => {
	if (manifest === null) return { image_id: null, models: null, main_model: null, tools: null, resources: null, pause: null, switches: null, knowledge: null, image_window: null, args };

	const settings: Types.Mutable<AgentSettings> = {
		image_id: manifest.versions.imageId,
		models: modelsOf(manifest),
		main_model: manifest.mainModel,
		tools: manifest.tools,
		resources: manifest.limits,
		pause: manifest.pause,
		switches: manifest.switches,
		knowledge: manifest.knowledge ?? null,
		image_window: manifest.imageWindow ?? null,
		args,
	};

	if (manifest.compaction !== undefined && manifest.compaction !== null) settings.compaction = manifest.compaction;

	return settings;
};

/** What the evaluator knows of an attempt as it ends: the score and validity for a scored one, why it failed for a failed one. */
export type Ending =
	| {
			readonly outcome: "scored";
			readonly verifier: Verifier;
			readonly validity: Validity;
			readonly usage: Usage | null;
			readonly recordings: Scored["recordings"];
			readonly extra: Partial<Pick<Scored, "interventions" | "code">>;
	  }
	| { readonly outcome: "failed"; readonly failure: Extract<Record, { readonly outcome: "failed" }>["failure"] };

/** One attempt's record. `files` and `evaluator_files` are read from the two run directories when it is written. */
export const recordOf = (options: {
	readonly task: Task;
	readonly agent: Agent;
	readonly runId: string;
	readonly set: string;
	readonly player: string;
	readonly runDir: string;
	readonly startedAt: string;
	readonly endedAt: string;
	readonly description: Description;
	readonly spec: Schema.JsonObject;
	readonly segment?: Segment;
	/** What the ready probe found of the agent's client; none for a human or when the probe did not run. */
	readonly clientReady?: ClientReady | null;
	readonly ending: Ending;
}) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const beside = options.ending.outcome === "scored" ? [RESULT] : [];
		const agentFiles: Array<readonly [string, string]> = [];

		if (options.agent.run_dir !== null) {
			for (const [name, path] of Object.entries(AGENT_FILES)) {
				if (yield* fs.exists(`${options.agent.run_dir}/${path}`)) agentFiles.push([name, relative(options.runDir, `${options.agent.run_dir}/${path}`)]);
			}
		}

		const files: globalThis.Record<string, string> = {};

		if (beside.length > 0) files["result"] = RESULT;

		if (yield* fs.exists(`${options.runDir}/${CLIENT_FRAMES}`)) files["client_frames"] = CLIENT_FRAMES;

		for (const [name, path] of agentFiles) files[name] = path;

		const listed = (yield* fs.readDirectory(options.runDir)).filter((entry) => entry !== RECORD);
		const version: typeof SCHEMA_VERSION = SCHEMA_VERSION;

		const common = {
			schema_version: version,
			backfilled: false,
			task: options.task,
			agent: options.agent,
			trial: { run_id: options.runId, set: options.set, host: hostname(), player: options.player, run_dir: options.runDir, started_at: options.startedAt, ended_at: options.endedAt },
			files,
			evaluator_files: [...new Set([...listed, ...beside])].toSorted(),
			description: options.description,
			spec: options.spec,
		};

		const segmented = options.segment === undefined ? common : { ...common, segment: options.segment };
		const placed = options.clientReady === undefined || options.clientReady === null ? segmented : { ...segmented, client_ready: options.clientReady };

		if (options.ending.outcome === "failed") return { ...placed, outcome: "failed", failure: options.ending.failure } satisfies Record;
		const { verifier, validity, usage, recordings, extra } = options.ending;

		return { ...placed, outcome: "scored", verifier, validity, usage, recordings, ...extra } satisfies Record;
	});

/** The flat row of `result.json` (docs/LIVE_TESTS.md, "Early-game tasks"), as readers before the run record take it. */
export const resultRow = (record: Scored): typeof ResultRow.Type => {
	const { task, agent, trial, verifier, validity, usage } = record;
	const { rewards: _, run_s, ...scored } = verifier;

	const row = {
		task: task.name,
		objective: task.objective,
		scenario: task.scenario,
		family: task.family,
		seed: task.seed,
		scene_digest: task.scene_digest,
		set: trial.set,
		label: agent.label,
		player: trial.player,
		run_id: trial.run_id,
		run_dir: trial.run_dir,
		seconds: task.cap_s,
		run_s,
		paused_s: validity.paused_s,
		unresumed_wait: validity.unresumed_wait,
		client_options_changed: validity.client_options_changed ?? [],
		...scored,
		server: record.recordings.server,
	};

	const told: Types.Mutable<Partial<Pick<Extract<typeof ResultRow.Type, { readonly mode: "agent" }>, "client_options_restore" | "interventions" | "code" | "rate_limit_waits" | "rate_limit_wait_s">>> =
		{};

	if ((validity.client_options_changed ?? []).length > 0) told.client_options_restore = CLIENT_OPTIONS_RESTORE;

	if (record.interventions !== undefined) told.interventions = record.interventions;

	if (usage === null) return { ...row, ...told, mode: "human", status: validity.status };

	if (record.code !== undefined) told.code = record.code;

	if (validity.rate_limit_waits !== undefined) told.rate_limit_waits = validity.rate_limit_waits;

	if (validity.rate_limit_wait_s !== undefined) told.rate_limit_wait_s = validity.rate_limit_wait_s;

	return {
		...told,
		...row,
		mode: "agent",
		agent: agent.name,
		agent_cmd: agent.cmd,
		agent_args: agent.args,
		agent_run_dir: agent.run_dir,
		source_frame_size: agent.source_frame_size,
		client_frames: record.recordings.client_frames,
		agent_outcome: validity.agent_outcome,
		rate_limited_calls: validity.rate_limited_calls,
		...usage,
		status: validity.status,
	};
};

/** JSON with every bigint seed written as its digits, as Python writes a 64-bit int. */
export const jsonText = (value: RecordJson, indent?: number): string => JSON.stringify(value, (_key, item: RecordJson) => (Predicate.isBigInt(item) ? JSON.rawJSON(item.toString()) : item), indent);

const encodeRecord = (record: Record): RecordJson => Schema.encodeSync(RunRecord)(record);

const encodeRow = (row: typeof ResultRow.Type): RecordJson => Schema.encodeSync(ResultRow)(row);

const encodeDescribed = (described: typeof Described.Type): RecordJson => Schema.encodeSync(Described)(described);

export const writeRecord = (runDir: string, record: Record) => writeAtomic(`${runDir}/${RECORD}`, `${jsonText(encodeRecord(record), 2)}\n`);

export const writeRescored = (runDir: string, record: Record) => writeAtomic(`${runDir}/${RESCORED}`, `${jsonText(encodeRecord(record), 2)}\n`);

export const writeResult = (runDir: string, row: typeof ResultRow.Type) => writeAtomic(`${runDir}/${RESULT}`, jsonText(encodeRow(row)));

export const writeVerifier = (runDir: string, verifier: Verifier) => writeAtomic(`${runDir}/${VERIFIER}`, `${jsonText(Schema.encodeSync(VerifierSection)(verifier), 2)}\n`);

export const writeSpec = (runDir: string, spec: Schema.JsonObject) => writeAtomic(`${runDir}/${SPEC}`, `${JSON.stringify(spec, null, 2)}\n`);

export const writeDescription = (runDir: string, described: typeof Described.Type) => writeAtomic(`${runDir}/${DESCRIPTION}`, `${jsonText(encodeDescribed(described), 2)}\n`);

/** UTC with milliseconds, as Python's `run_record.utc_now`. */
export const utc = (ms: number): string => new Date(ms).toISOString();

export type { RecordJson };
