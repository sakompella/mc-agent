import { createHash } from "node:crypto";
import { Schema } from "effect";
import type { RecordJson } from "@lamo/core/json";
import { parseJson, pythonDumps } from "@lamo/core/python-json";
import { ResourcesSummary } from "./resource-record.ts";

export { parseJson, type RecordJson };

export const SCHEMA_VERSION = 1;

const Seconds = Schema.Number;

const Count = Schema.Int;

const Sha256 = Schema.String;

const Counts = Schema.Record(Schema.String, Count);

/** A seed as `parseJson` reads it: Python draws world seeds over 64 bits, past what a number holds exactly. */
const Seed = Schema.Union([Schema.Int, Schema.BigInt]);

const RecordValue: Schema.Codec<RecordJson> = Schema.Union([
	Schema.Null,
	Schema.Boolean,
	Schema.Number,
	Schema.BigInt,
	Schema.String,
	Schema.Array(Schema.suspend(() => RecordValue)),
	Schema.Record(
		Schema.String,
		Schema.suspend(() => RecordValue),
	),
]);

/** A section of the trial description. Fields this reader does not know are kept, as Python keeps them in `comparison`. */
const described = <Fields extends Schema.Struct.Fields>(fields: Fields) => Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, RecordValue)]);

const Task = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	scenario: Schema.String,
	family: Schema.String,
	seed: Seed,
	scene_digest: Schema.String,
	objective: Schema.String,
	cap_s: Seconds,
	version: Schema.String,
	drawn: Schema.optionalKey(Schema.JsonObject),
	/** The rules the run adds to the task's own (`respawn_protection_s`); left out when it adds none. */
	rules: Schema.optionalKey(Schema.JsonObject),
});

const Frame = Schema.Struct({ width: Schema.Int, height: Schema.Int });

const Agent = Schema.Struct({
	name: Schema.Literals(["programming", "human"]),
	label: Schema.String,
	version: Schema.NullOr(Schema.String),
	commit: Schema.NullOr(Schema.String),
	dirty: Schema.NullOr(Schema.Boolean),
	diff_sha256: Schema.NullOr(Sha256),
	untracked_sha256: Schema.NullOr(Sha256),
	models: Schema.Record(Schema.String, Schema.String),
	switches: Schema.Record(Schema.String, Schema.NullOr(Schema.Union([Schema.Boolean, Schema.Number]))),
	source_frame_size: Schema.NullOr(Frame),
	cmd: Schema.Array(Schema.String),
	args: Schema.Array(Schema.String),
	run_dir: Schema.NullOr(Schema.String),
});

const Trial = Schema.Struct({
	run_id: Schema.String,
	set: Schema.String,
	host: Schema.String,
	player: Schema.String,
	run_dir: Schema.String,
	started_at: Schema.String,
	ended_at: Schema.String,
});

const ReachScore = Schema.Struct({
	start_distance: Schema.NullOr(Schema.Number),
	min_distance: Schema.NullOr(Schema.Number),
	final_distance: Schema.NullOr(Schema.Number),
	last_progress_s: Seconds,
	falls: Count,
	stall_s: Seconds,
});

const Region = Schema.Array(Schema.Int);

export const Verifier = Schema.Struct({
	rewards: Schema.Record(Schema.String, Schema.Number),
	end: Schema.String,
	done: Schema.Boolean,
	time_to_done_s: Schema.NullOr(Seconds),
	run_s: Seconds,
	milestones: Schema.Record(Schema.String, Seconds),
	deaths: Count,
	region: Schema.optionalKey(Region),
	left_region: Schema.optionalKey(Schema.Boolean),
	left_region_s: Schema.optionalKey(Schema.NullOr(Seconds)),
	reach: Schema.optionalKey(ReachScore),
	bench: Schema.optionalKey(Schema.JsonObject),
});

const interventionFields = {
	kind: Schema.Literals(["message", "kill"]),
	at_s: Seconds,
	text: Schema.optionalKey(Schema.String),
};

const Intervention = described(interventionFields);

export const Reconcile = Schema.Struct({
	exit_code: Schema.Int,
	settled: Schema.NullOr(Schema.JsonObject),
});

export const Sent = Schema.Struct({
	...interventionFields,
	sent_s: Seconds,
	delivered: Schema.optionalKey(Schema.Boolean),
	signal: Schema.optionalKey(Schema.String),
	reconcile: Schema.optionalKey(Reconcile),
});

const Validity = Schema.Struct({
	status: Schema.String,
	client_options_changed: Schema.optionalKey(Schema.Array(Schema.String)),
	paused_s: Seconds,
	unresumed_wait: Schema.Boolean,
	rate_limited_calls: Count,
	rate_limit_waits: Schema.optionalKey(Count),
	rate_limit_wait_s: Schema.optionalKey(Seconds),
	agent_outcome: Schema.NullOr(Schema.String),
	/** `Availability` in `availability.ts`; an agent's run since it was recorded. */
	availability: Schema.optionalKey(
		Schema.Struct({
			window_s: Seconds,
			out_s: Schema.Struct({ rate_limit: Seconds, control: Seconds, client_gone: Seconds, model_error: Schema.optionalKey(Seconds) }),
			available_share: Schema.Number,
		}),
	),
});

const Tokens = Schema.Struct({
	input: Count,
	output: Count,
	cache_read: Count,
	cache_write: Count,
});

const usageFields = {
	cost_usd: Schema.NullOr(Schema.Number),
	tokens: Tokens,
	mind_turns: Count,
	model_calls: Counts,
	inputs_applied: Count,
	inputs_refused: Count,
	papercuts: Count,
	bash_commands: Schema.optionalKey(Count),
	executions: Schema.optionalKey(Count),
	idle_s: Schema.optionalKey(Seconds),
	last_turn_s: Schema.optionalKey(Schema.NullOr(Seconds)),
	quiet_s: Schema.optionalKey(Seconds),
	nudges: Schema.optionalKey(Count),
};

const Usage = Schema.Struct(usageFields);

const Recordings = Schema.Struct({
	server: Schema.NullOr(Schema.JsonObject),
	client_frames: Schema.NullOr(Schema.JsonObject),
	resources: Schema.optionalKey(ResourcesSummary),
	/** The player's replay of the run (`liveeval/src/replays.ts`), when the server's set records replays. */
	replay: Schema.optionalKey(Schema.Struct({ file: Schema.String, bytes: Count, sources: Schema.Array(Schema.String), left_out: Schema.optionalKey(Schema.Array(Schema.String)) })),
});

/** One latency stage over a run, nearest-rank, in milliseconds (`fps` in frames per second). */
export const Percentiles = Schema.Struct({ count: Count, p50: Schema.Number, p90: Schema.Number, p99: Schema.Number });

export type Percentiles = typeof Percentiles.Type;

/** `code` in a scored record: what the agent's code did (`docs/LIVE_TESTS.md`, "Code metrics"). */
export const CodeMetrics = Schema.Struct({
	executions: Count,
	distinct_programs: Count,
	reruns: Count,
	revisions: Counts,
	lines_left: Schema.NullOr(Count),
	game_requests: Count,
	long_run_share: Schema.NullOr(Schema.Number),
	program_s: Seconds,
	turn_s: Seconds,
	idle_s: Seconds,
	main_turn_s: Schema.optionalKey(Seconds),
	ai_call_s: Schema.optionalKey(Seconds),
	time_share: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
	programs_ended: Schema.optionalKey(Counts),
	plumbing_errors: Counts,
	ai_calls: Counts,
	bot_calls: Schema.optionalKey(Counts),
	first_input_s: Schema.NullOr(Seconds),
	first_revision_s: Schema.NullOr(Seconds),
	papercuts: Schema.Struct({ play: Count, post_run: Count }),
	latency: Schema.optionalKey(Schema.Record(Schema.String, Percentiles)),
	model_latency: Schema.optionalKey(Schema.Record(Schema.String, Percentiles)),
});

export type CodeMetrics = typeof CodeMetrics.Type;

const Server = described({
	paper: Schema.NullOr(Schema.String),
	telemetry_plugin: Schema.NullOr(Schema.String),
	telemetry_plugin_sha256: Schema.NullOr(Sha256),
});

const Client = described({
	machine: Schema.NullOr(Schema.String),
	minecraft: Schema.NullOr(Schema.String),
	mod: Schema.NullOr(Schema.String),
	mod_sha256: Schema.NullOr(Sha256),
	renderer: Schema.NullOr(Schema.String),
	frame: Schema.NullOr(described({ width: Schema.Int, height: Schema.Int })),
	fov: Schema.NullOr(Schema.Int),
	gamma: Schema.optionalKey(Schema.NullOr(Schema.Number)),
});

const AgentSettings = described({
	image_id: Schema.NullOr(Schema.String),
	protocol: Schema.optionalKey(Schema.NullOr(Schema.Int)),
	models: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
	main_model: Schema.NullOr(Schema.String),
	tools: Schema.NullOr(Schema.JsonObject),
	resources: Schema.NullOr(Schema.JsonObject),
	pause: Schema.NullOr(Schema.JsonObject),
	switches: Schema.NullOr(Schema.JsonObject),
	knowledge: Schema.optionalKey(Schema.NullOr(Schema.JsonObject)),
	image_window: Schema.optionalKey(Schema.NullOr(described({ min: Schema.Int, max: Schema.Int }))),
	compaction: Schema.optionalKey(Schema.JsonObject),
	args: Schema.Array(Schema.String),
});

const Restoration = described({
	method: Schema.Literals(["region-clone", "world-template"]),
	region: Schema.optionalKey(Region),
	template: Schema.optionalKey(described({ name: Schema.String, seed: Seed, sha256: Sha256 })),
	world_settings: Schema.Array(Schema.String),
});

export const Description = described({
	set: Schema.String,
	server: Server,
	client: Client,
	agent: Schema.NullOr(AgentSettings),
	verifier: Schema.String,
	restoration: Restoration,
	interventions: Schema.optionalKey(Schema.Array(Intervention)),
	agent_manifest: Schema.NullOr(Schema.Struct({ path: Schema.String, sha256: Sha256 })),
	spec_digest: Schema.optionalKey(Schema.String),
	team_digest: Schema.optionalKey(Schema.String),
});

export type Description = typeof Description.Type;

export const Described = Schema.Struct({ task: Task, description: Description });

/** Whether a check of the ready probe passed; null where no attempt got to it. */
const Check = Schema.NullOr(Schema.Boolean);

/**
 * What the ready probe found of the agent's client (`client-ready.ts`): the probe's attempts and the client restarts they led to, the checks of the last attempt, the time the client tick took
 * to end a no-op input and the control lease's renewal round trip (ms), the client's measured tick interval after the set-up (ms; records from before it have none), and why the probe gave up, null when it did not.
 */
export const ClientReady = Schema.Struct({
	attempts: Count,
	restarts: Count,
	checks: Schema.Struct({ ticking: Check, in_player_list: Check, lease_renewal: Check, noop_input: Check, game_screen: Check, frame_fresh: Check, tick_pace: Schema.optionalKey(Check) }),
	noop_input_ms: Schema.NullOr(Schema.Number),
	lease_rtt_ms: Schema.NullOr(Schema.Number),
	tick_interval_ms: Schema.optionalKey(Schema.NullOr(Schema.Number)),
	failure: Schema.NullOr(Schema.String),
});

export type ClientReady = typeof ClientReady.Type;

/** Where a later segment of a continued run stands (`continuation.ts`): its number, 1 for the first continuation, the first segment's run id and the one before. */
export const Segment = Schema.Struct({ index: Schema.Int, first: Schema.String, previous: Schema.String });

export type Segment = typeof Segment.Type;

const commonFields = {
	schema_version: Schema.Literal(SCHEMA_VERSION),
	backfilled: Schema.Boolean,
	task: Task,
	agent: Agent,
	trial: Trial,
	files: Schema.Record(Schema.String, Schema.String),
	evaluator_files: Schema.Array(Schema.String),
	description: Schema.optionalKey(Description),
	spec: Schema.optionalKey(Schema.JsonObject),
	segment: Schema.optionalKey(Segment),
	client_ready: Schema.optionalKey(ClientReady),
};

export const Scored = Schema.Struct({
	...commonFields,
	outcome: Schema.Literal("scored"),
	verifier: Verifier,
	validity: Validity,
	usage: Schema.NullOr(Usage),
	recordings: Recordings,
	interventions: Schema.optionalKey(Schema.Array(Sent)),
	code: Schema.optionalKey(CodeMetrics),
});

export const Failed = Schema.Struct({
	...commonFields,
	outcome: Schema.Literal("failed"),
	failure: Schema.Struct({ type: Schema.String, message: Schema.String }),
});

export const RunRecord = Schema.Union([Scored, Failed]);

export type RunRecord = typeof RunRecord.Type;

export type Scored = typeof Scored.Type;

const rowFields = {
	task: Schema.String,
	objective: Schema.String,
	scenario: Schema.String,
	family: Schema.String,
	seed: Seed,
	scene_digest: Schema.String,
	set: Schema.String,
	label: Schema.String,
	player: Schema.String,
	run_id: Schema.String,
	run_dir: Schema.String,
	seconds: Seconds,
	run_s: Seconds,
	paused_s: Seconds,
	unresumed_wait: Schema.Boolean,
	client_options_changed: Schema.optionalKey(Schema.Array(Schema.String)),
	client_options_restore: Schema.optionalKey(Schema.String),
	end: Schema.String,
	done: Schema.Boolean,
	time_to_done_s: Schema.NullOr(Seconds),
	milestones: Schema.Record(Schema.String, Seconds),
	deaths: Count,
	region: Schema.optionalKey(Region),
	left_region: Schema.optionalKey(Schema.Boolean),
	left_region_s: Schema.optionalKey(Schema.NullOr(Seconds)),
	reach: Schema.optionalKey(ReachScore),
	bench: Schema.optionalKey(Schema.JsonObject),
	interventions: Schema.optionalKey(Schema.Array(Sent)),
	server: Schema.NullOr(Schema.JsonObject),
	status: Schema.String,
};

/** `result.json`: the flat row of a scored record, for readers from before the run record. */
export const ResultRow = Schema.Union([
	Schema.Struct({ ...rowFields, mode: Schema.Literal("human") }),
	Schema.Struct({
		...rowFields,
		...usageFields,
		mode: Schema.Literal("agent"),
		agent: Schema.String,
		agent_cmd: Schema.Array(Schema.String),
		agent_args: Schema.Array(Schema.String),
		agent_run_dir: Schema.NullOr(Schema.String),
		source_frame_size: Schema.NullOr(Frame),
		client_frames: Schema.NullOr(Schema.JsonObject),
		agent_outcome: Schema.NullOr(Schema.String),
		rate_limited_calls: Count,
		rate_limit_waits: Schema.optionalKey(Count),
		rate_limit_wait_s: Schema.optionalKey(Seconds),
		code: Schema.optionalKey(CodeMetrics),
	}),
]);

/**
 * Python's `json.dumps(value)` text, with every number, bigints included, written as Python writes a float: a JavaScript number does not
 * say whether Python read it as an int, so this is the text for `canonical` values, not for writing a record Python wrote.
 */
export const pythonJson = (value: RecordJson): string => pythonDumps(value, { numbers: "floats" });

/** Python's `json.dumps(run_record.canonical(value), sort_keys=True)`: the text `digest` hashes. */
export const canonical = (value: RecordJson): string => pythonDumps(value, { numbers: "floats", sortKeys: true });

export const digest = (value: RecordJson): string => createHash("sha256").update(canonical(value)).digest("hex").slice(0, 12);

/** Runs of one version played the same task. A scene family's revision joins the digest from its first TypeScript revision on, so Python's versions stay as they were. */
export const taskVersion = (sceneDigest: string, objective: string, capS: number, revision: number): string =>
	digest(revision === 0 ? [sceneDigest, objective, capS] : [sceneDigest, objective, capS, revision]);

/** The `code` section of the agent's manifest; manifests from before untracked files were hashed have no `untrackedSha256`. */
export interface ManifestCode {
	readonly commit: string | null;
	readonly dirty: boolean | null;
	readonly diffSha256?: string | null;
	readonly untrackedSha256?: string | null;
}

/** `docs/LOGS.md`, "The run record": null without a commit, and for a dirty manifest whose untracked files were not hashed. */
export const agentVersion = (code: ManifestCode): string | null => {
	if (code.commit === null || (code.dirty === true && code.untrackedSha256 === undefined)) return null;
	const diff = code.diffSha256 ? `-dirty-${code.diffSha256.slice(0, 8)}` : "";
	const untracked = code.untrackedSha256 ? `-untracked-${code.untrackedSha256.slice(0, 8)}` : "";

	return `${code.commit.slice(0, 12)}${diff}${untracked}`;
};

const unknownFields = (description: Description): string[] =>
	Object.entries({ server: description.server, client: description.client, agent: description.agent ?? {} }).flatMap(([section, fields]) =>
		Object.entries(fields).flatMap(([field, value]) => (value === null ? [`${section}.${field}`] : [])),
	);

export const encodeDescription = Schema.encodeSync(Description);

/** Older team records describe only the member. They cannot be grouped with solo runs or with other teams. */
export const missingTeamSettings = (record: RunRecord): boolean => record.description?.team_digest === undefined && record.outcome === "scored" && record.verifier.bench?.["team_run"] !== undefined;

/** The digest runs played under the same conditions share: the description but `agent_manifest`. Null when it is missing or has an unknown field. */
export const comparison = (description: Description | undefined): string | null => {
	if (description === undefined || unknownFields(description).length > 0) return null;
	const { agent_manifest: _, ...conditions } = encodeDescription(description);

	return digest(conditions);
};
