import { createHash } from "node:crypto";
import { Predicate, Schema } from "effect";

export const SCHEMA_VERSION = 1;

const Seconds = Schema.Number;

const Count = Schema.Int;

const Sha256 = Schema.String;

const Counts = Schema.Record(Schema.String, Count);

/** A seed as `parseJson` reads it: Python draws world seeds over 64 bits, past what a number holds exactly. */
const Seed = Schema.Union([Schema.Int, Schema.BigInt]);

/** A JSON value as `parseJson` reads it. */
export type RecordJson = null | boolean | number | bigint | string | readonly RecordJson[] | { readonly [key: string]: RecordJson };

const RecordValue: Schema.Codec<RecordJson> = Schema.Union([
	Schema.Null,
	Schema.Boolean,
	Schema.Number,
	Schema.BigInt,
	Schema.String,
	Schema.Array(Schema.suspend(() => RecordValue)),
	Schema.Record(Schema.String, Schema.suspend(() => RecordValue)),
]);

/** A section of the trial description. Fields this reader does not know are kept, as Python keeps them in `comparison`. */
const described = <Fields extends Schema.Struct.Fields>(fields: Fields) =>
	Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, RecordValue)]);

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

const Verifier = Schema.Struct({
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
	agent_outcome: Schema.NullOr(Schema.String),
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
};

const Usage = Schema.Struct(usageFields);

const Recordings = Schema.Struct({
	server: Schema.NullOr(Schema.JsonObject),
	client_frames: Schema.NullOr(Schema.JsonObject),
});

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
	plumbing_errors: Counts,
	ai_calls: Counts,
	first_input_s: Schema.NullOr(Seconds),
	first_revision_s: Schema.NullOr(Seconds),
	papercuts: Schema.Struct({ play: Count, post_run: Count }),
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
});

export type Description = typeof Description.Type;

export const Described = Schema.Struct({ task: Task, description: Description });

const commonFields = {
	schema_version: Schema.Literal(SCHEMA_VERSION),
	backfilled: Schema.Boolean,
	task: Task,
	agent: Agent,
	trial: Trial,
	files: Schema.Record(Schema.String, Schema.String),
	evaluator_files: Schema.Array(Schema.String),
	description: Schema.optionalKey(Description),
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
		code: Schema.optionalKey(CodeMetrics),
	}),
]);

const INTEGER = /^-?\d+$/;

/** `JSON.parse`, keeping an integer past 2^53 exact as a bigint, as Python reads it. */
export const parseJson = (text: string): RecordJson =>
	JSON.parse(text, (_key, value: RecordJson, context?: { readonly source?: string }) =>
		context?.source !== undefined && INTEGER.test(context.source) && !Number.isSafeInteger(value) ? BigInt(context.source) : value,
	);

const isArray = (value: RecordJson): value is readonly RecordJson[] => Array.isArray(value);

/** Python's `repr` of a float. */
export const pythonFloat = (number: number): string => {
	if (Number.isNaN(number)) return "NaN";

	if (!Number.isFinite(number)) return number > 0 ? "Infinity" : "-Infinity";
	const sign = number < 0 || Object.is(number, -0) ? "-" : "";
	const [mantissa = "0", exponentText = "0"] = Math.abs(number).toExponential().split("e");
	const digits = mantissa.replace(".", "");
	const exponent = Number(exponentText);

	if (exponent < -4 || exponent >= 16) {
		const significand = digits.length === 1 ? digits : `${digits.slice(0, 1)}.${digits.slice(1)}`;

		return `${sign}${significand}e${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`;
	}

	if (exponent < 0) return `${sign}0.${"0".repeat(-exponent - 1)}${digits}`;

	return `${sign}${digits.slice(0, exponent + 1).padEnd(exponent + 1, "0")}.${digits.slice(exponent + 1) || "0"}`;
};

const ESCAPES: ReadonlyMap<string, string> = new Map([
	['"', '\\"'],
	["\\", "\\\\"],
	["\n", "\\n"],
	["\r", "\\r"],
	["\t", "\\t"],
	["\b", "\\b"],
	["\f", "\\f"],
]);

const pythonString = (text: string): string =>
	`"${text.replace(/[\\"]|[^ -~]/g, (unit) => ESCAPES.get(unit) ?? `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)}"`;

type Entry = readonly [string, RecordJson];

const write = (value: RecordJson, order: (entries: Entry[]) => Entry[]): string => {
	if (value === null) return "null";

	if (Predicate.isBoolean(value)) return value ? "true" : "false";

	if (Predicate.isNumber(value)) return pythonFloat(value);

	if (Predicate.isBigInt(value)) return pythonFloat(Number(value));

	if (Predicate.isString(value)) return pythonString(value);

	if (isArray(value)) return `[${value.map((item) => write(item, order)).join(", ")}]`;

	return `{${order(Object.entries(value)).map(([key, item]) => `${pythonString(key)}: ${write(item, order)}`).join(", ")}}`;
};

const codePoints = (text: string): number[] => Array.from(text, (character) => character.codePointAt(0) ?? 0);

/** Python's order of two strings: by code point. */
export const byText = (left: string, right: string): number => {
	const a = codePoints(left);
	const b = codePoints(right);

	for (let index = 0; index < Math.min(a.length, b.length); index++) {
		if (a[index] !== b[index]) return (a[index] ?? 0) - (b[index] ?? 0);
	}

	return a.length - b.length;
};

const byKey = ([left]: Entry, [right]: Entry): number => byText(left, right);

/**
 * Python's `json.dumps(value)` text, with every number, bigints included, written as Python writes a float: a JavaScript number does not
 * say whether Python read it as an int, so this is the text for `canonical` values, not for writing a record Python wrote.
 */
export const pythonJson = (value: RecordJson): string => write(value, (entries) => entries);

/** Python's `json.dumps(run_record.canonical(value), sort_keys=True)`: the text `digest` hashes. */
export const canonical = (value: RecordJson): string => write(value, (entries) => entries.toSorted(byKey));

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

/** The digest runs played under the same conditions share: the description but `agent_manifest`. Null when it is missing or has an unknown field. */
export const comparison = (description: Description | undefined): string | null => {
	if (description === undefined || unknownFields(description).length > 0) return null;
	const { agent_manifest: _, ...conditions } = encodeDescription(description);

	return digest(conditions);
};
