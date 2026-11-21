import { hostname } from "node:os";
import { relative } from "node:path";
import { Effect, FileSystem, Predicate, Schema, type Types } from "effect";
import { writeAtomic } from "./world-backup.ts";
import { agentVersion, type Description, Described, type RecordJson, RunRecord, ResultRow, SCHEMA_VERSION, type Segment } from "./run-record.ts";

export const RECORD = "run.json";

/** `result(record)`, written beside a scored record. */
export const RESULT = "result.json";

/** The trial description, written before the attempt and again once the agent's manifest is read; the record copies it. */
export const DESCRIPTION = "description.json";

/** The run's spec as it was played: a spec `liveeval run` takes again. */
export const SPEC = "spec.json";

/** The spec the programming agent was given: the run's, playing the drawn objective for the run's time cap. */
export const AGENT_SPEC = "agent-spec.json";

export const CLIENT_FRAMES_DIR = "client-frames";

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

/** The agent's manifest as far as the evaluator reads it; every part is optional, as a run can die before it is written. */
export const Manifest = Schema.Struct({
	code: Schema.optionalKey(
		Schema.NullOr(
			Schema.Struct({
				commit: Schema.NullOr(Schema.String),
				dirty: Schema.NullOr(Schema.Boolean),
				diffSha256: Schema.optionalKey(Schema.NullOr(Schema.String)),
				untrackedSha256: Schema.optionalKey(Schema.NullOr(Schema.String)),
			}),
		),
	),
	models: Schema.optionalKey(
		Schema.Record(Schema.String, Schema.Struct({ route: Schema.String, model: Schema.String, effort: Schema.optionalKey(Schema.Literals(["low", "medium", "high", "max"])) })),
	),
	switches: Schema.optionalKey(Schema.Record(Schema.String, Schema.NullOr(Schema.Union([Schema.Boolean, Schema.Number])))),
	versions: Schema.optionalKey(Schema.Struct({ imageId: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
	mainModel: Schema.optionalKey(Schema.NullOr(Schema.String)),
	tools: Schema.optionalKey(Schema.NullOr(Schema.JsonObject)),
	limits: Schema.optionalKey(Schema.NullOr(Schema.JsonObject)),
	pause: Schema.optionalKey(Schema.NullOr(Schema.JsonObject)),
	knowledge: Schema.optionalKey(Schema.NullOr(Schema.JsonObject)),
	imageWindow: Schema.optionalKey(Schema.NullOr(Schema.Struct({ min: Schema.Int, max: Schema.Int }))),
	compaction: Schema.optionalKey(Schema.NullOr(Schema.JsonObject)),
	outcome: Schema.optionalKey(Schema.NullOr(Schema.JsonObject)),
});

export type Manifest = typeof Manifest.Type;

export const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest));

const modelsOf = (manifest: Manifest): globalThis.Record<string, string> =>
	Object.fromEntries(
		Object.entries(manifest.models ?? {}).map(([alias, model]) => [alias, `${model.route}/${model.model}${model.effort === undefined || model.effort === "medium" ? "" : `@${model.effort}`}`]),
	);

/** Who played: for an agent, the code, models and switches its manifest names, if it got as far as writing one. */
export const agentRecord = (options: {
	readonly name: Agent["name"];
	readonly label: string;
	readonly cmd: ReadonlyArray<string>;
	readonly args: ReadonlyArray<string>;
	readonly sourceFrameSize: Agent["source_frame_size"];
	readonly agentDir: string | null;
	readonly manifest: Manifest;
}): Agent => {
	const code = options.manifest.code ?? { commit: null, dirty: null };

	return {
		name: options.name,
		label: options.label,
		version: agentVersion(code),
		commit: code.commit,
		dirty: code.dirty,
		diff_sha256: code.diffSha256 ?? null,
		untracked_sha256: code.untrackedSha256 ?? null,
		models: modelsOf(options.manifest),
		switches: options.manifest.switches ?? {},
		source_frame_size: options.sourceFrameSize,
		cmd: options.cmd,
		args: options.args,
		run_dir: options.agentDir,
	};
};

/** The agent's settings for the trial description; `compaction` only when the run's spec set compaction settings of its own (thresholds, summary prompt). */
export const agentSettings = (manifest: Manifest, args: ReadonlyArray<string>): AgentSettings => {
	const settings: Types.Mutable<AgentSettings> = {
		image_id: manifest.versions?.imageId ?? null,
		models: manifest.models === undefined ? null : modelsOf(manifest),
		main_model: manifest.mainModel ?? null,
		tools: manifest.tools ?? null,
		resources: manifest.limits ?? null,
		pause: manifest.pause ?? null,
		switches: manifest.switches ?? null,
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

		const placed = options.segment === undefined ? common : { ...common, segment: options.segment };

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

export const writeResult = (runDir: string, row: typeof ResultRow.Type) => writeAtomic(`${runDir}/${RESULT}`, jsonText(encodeRow(row)));

export const writeSpec = (runDir: string, spec: Schema.JsonObject) => writeAtomic(`${runDir}/${SPEC}`, `${JSON.stringify(spec, null, 2)}\n`);

export const writeDescription = (runDir: string, described: typeof Described.Type) => writeAtomic(`${runDir}/${DESCRIPTION}`, `${jsonText(encodeDescribed(described), 2)}\n`);

/** UTC with milliseconds, as Python's `run_record.utc_now`. */
export const utc = (ms: number): string => new Date(ms).toISOString();

export type { RecordJson };
