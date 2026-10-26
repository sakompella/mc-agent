import { createHash } from "node:crypto";
import { homedir, hostname } from "node:os";
import { basename, join, resolve } from "node:path";
import { Effect, FileSystem, Predicate, Schema } from "effect";
import { parseSettings, withEnvironment, type Environment } from "@lamo/tools/site";
import { sum } from "./python-numbers.ts";
import { pythonFloat, type RunRecord } from "./run-record.ts";
import { byText, RECORD_FILE, readRecord, RecordUnreadable } from "./run-records.ts";

/** The Harbor release the export is checked against (`liveeval harbor-check`). */
export const HARBOR_VERSION = "0.24.0";

/** Namespace of the trial and job ids, so exporting a run again gives it the same id. */
const IDS = "5d0f1c7e-8a52-4c1b-9a3e-6f2b7c41d9a0";

/** In a job directory this command wrote, which it may therefore replace whole. */
export const MARK = ".liveeval-harbor-export";

const RECORD = "record.json";

const RAW_LOGS = ["agent_manifest", "trace", "conversation", "papercuts", "rate_limits"];

/** Harbor's exception for a refused model call: a rate-limited run is an errored trial with no reward. */
const RATE_LIMITED = "ApiRateLimitError";

/** A run whose client's guarded options differ from the template: an errored trial with no reward, not a model refusal. */
const OPTIONS_CHANGED = "ClientOptionsChanged";

const OPTIONS_CHANGED_STATUS = "options-changed";

/** Harbor has no environment type for a human at a Minecraft client, so a human trial names none and Harbor reads its default. */
export const HUMAN_ENVIRONMENT = "none: a human played at a Minecraft client";

/** Labels shown as they are; any other is the operator's own text, shown as its digest. */
const LABELS = ["programming", "human"];

const AGENT_OUTCOMES = ["time", "finished", "stopped", "rate-limited", "idle"];

/** Python's `\w`, `\d`, `\s` and `\b`, which match Unicode letters, digits and spaces. */
const WORD = String.raw`[\p{L}\p{N}_]`;

const DIGIT = String.raw`\p{Nd}`;

const SPACE = String.raw`\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000`;

const EDGE = `(?:(?<=${WORD})(?!${WORD})|(?<!${WORD})(?=${WORD}))`;

const whole = (pattern: string): RegExp => new RegExp(`^(?:${pattern})$`, "u");

const NAME = whole(String.raw`[A-Za-z_][A-Za-z0-9_.]*`);

const MODEL = whole(String.raw`[${WORD.slice(1, -1)}.-]+/[${WORD.slice(1, -1)}.:@-]+`);

const HOSTNAME = whole("[A-Za-z][A-Za-z0-9-]{1,62}");

/** The agent flags shown without `--include-raw` (`sandbox/src/cli.ts`), and the values each takes. */
const AGENT_FLAGS: ReadonlyMap<string, RegExp> = new Map([
	["--model", NAME],
	["--disable-tool", NAME],
	["--max-pause-minutes", whole(String.raw`${DIGIT}+(?:\.${DIGIT}+)?`)],
	["--seconds", whole(String.raw`${DIGIT}+(?:\.${DIGIT}+)?`)],
]);

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, String.raw`\$&`);

const HEX = "[0-9A-Fa-f]{1,4}";

/** What `scrub` replaces in everything the export writes, in order. */
const PRIVATE: ReadonlyArray<readonly [RegExp, (match: string) => string]> = [
	[
		new RegExp(String.raw`(?<![${WORD.slice(1, -1)}.~-])/(?:home|Users|root|nix|tmp|mnt|srv|opt|var|run|etc|data|media)/[^${SPACE}"'<>]*`, "gu"),
		(match) => match.replace(/\/+$/, "").split("/").at(-1) ?? "",
	],
	[new RegExp(String.raw`${EDGE}(?!127\.)${DIGIT}{1,3}(?:\.${DIGIT}{1,3}){3}${EDGE}`, "gu"), () => "<address>"],
	[
		new RegExp(String.raw`(?<![${WORD.slice(1, -1)}:])(?:(?:${HEX}:){7}${HEX}|(?:${HEX}(?::${HEX})*)?::(?:${HEX}(?::${HEX})*)?)(?![${WORD.slice(1, -1)}:])`, "gu"),
		() => "<address>",
	],
	[new RegExp(String.raw`${EDGE}[${WORD.slice(1, -1)}-]+\.(?:local|lan|ts\.net)${EDGE}`, "gu"), () => "<host>"],
	[new RegExp(`${EDGE}${escapeRegExp(basename(homedir()))}${EDGE}`, "gu"), () => "<user>"],
];

/** This machine's name and the hosts every set's settings name (server, client node, SSH targets), longest first. */
export const knownHosts = (checkout: string, environment: Environment) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const siteEnv = join(checkout, "run", "site.env");
		const setsDir = join(checkout, "run", "sets");
		const sets = (yield* fs.readDirectory(setsDir).pipe(Effect.orElseSucceed(() => []))).filter((entry) => entry.endsWith(".env")).toSorted(byText).map((entry) => join(setsDir, entry));
		const files = [...((yield* fs.exists(siteEnv)) ? [siteEnv] : []), ...sets];

		const settings = yield* Effect.forEach(files, (file) =>
			fs.readFileString(file).pipe(
				Effect.flatMap((text) => parseSettings(basename(file), file, text)),
				Effect.map((parsed) => withEnvironment(parsed, environment)),
			),
		);

		const values = [hostname(), hostname(), ...settings.flatMap((each) => [...each].flatMap(([key, value]) => (/_(?:HOST|NODE|SSH)$/.test(key) ? [value] : [])))];

		const words = new Set(
			values.flatMap((value) => value.split(new RegExp(`[${SPACE}@]+`, "u")).flatMap((word) => [word, word.split(".")[0] ?? ""])).filter((part) => HOSTNAME.test(part) && part !== "ssh"),
		);

		return [...words].toSorted((left, right) => right.length - left.length || byText(left, right));
	});

/** The second layer: each absolute host path cut to its last part, and each address other than loopback, host name in a local or tailnet domain or in `hosts`, and this user's name replaced. */
export const scrubber = (hosts: ReadonlyArray<string>): ((text: string) => string) => {
	const named = hosts.length === 0 ? undefined : new RegExp(`(?<![${WORD.slice(1, -1)}.-])(?:${hosts.map(escapeRegExp).join("|")})(?![${WORD.slice(1, -1)}-])`, "gu");

	return (text) => {
		const cleaned = PRIVATE.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), text);

		return named === undefined ? cleaned : cleaned.replace(named, "<host>");
	};
};

/** The agent flags of `AGENT_FLAGS` with values they take; anything else, which may be any text, is left out. */
const flags = (args: ReadonlyArray<string>): string[] =>
	args.flatMap((arg, index) => {
		const value = args[index + 1];

		return AGENT_FLAGS.get(arg)?.test(value ?? "") === true && value !== undefined ? [arg, value] : [];
	});

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const labelShown = (text: string): string => (LABELS.includes(text) ? text : `label-${sha256(text).slice(0, 8)}`);

/** A number Python reads or makes as a float, written as Python writes it (`1.0`, `1e-05`); a JavaScript number here is Python's int. Harbor's models keep the difference. */
export class PythonFloat {
	constructor(readonly value: number) {}
}

/** JSON as Python holds it, ints and floats apart. */
export type Json = null | boolean | number | bigint | string | PythonFloat | readonly Json[] | Fields;

interface Fields {
	readonly [key: string]: Json;
}

const INTEGER = /^-?\d+$/;

/** `json.loads`: an integer stays an int (a bigint past 2^53), any other number is a float. */
export const parsePython = (text: string): Json =>
	JSON.parse(text, (_key, value: Json, context?: { readonly source?: string }) => {
		if (!Predicate.isNumber(value) || context?.source === undefined) return value;

		if (!INTEGER.test(context.source)) return new PythonFloat(value);

		return Number.isSafeInteger(value) ? value : BigInt(context.source);
	});

const isFields = (value: Json | undefined): value is Fields => Predicate.isObject(value) && !Array.isArray(value) && !(value instanceof PythonFloat);

const isScalar = (value: Json): boolean => value === null || Predicate.isBoolean(value) || Predicate.isNumber(value) || Predicate.isBigInt(value) || value instanceof PythonFloat;

/** The entries of a map whose keys the record does not fix (switches, limits, counts) that have a plain name and a number, flag or null. */
const scalars = (mapping: Json | undefined): Json => (isFields(mapping) ? Object.fromEntries(Object.entries(mapping).filter(([key, value]) => NAME.test(key) && isScalar(value))) : null);

const names = (values: Json | undefined): Json => (Array.isArray(values) ? values.filter((value): value is string => Predicate.isString(value) && NAME.test(value)) : []);

const texts = (values: Json | undefined): string[] => (Array.isArray(values) ? values.filter(Predicate.isString) : []);

const models = (mapping: Json | undefined): Json =>
	isFields(mapping) ? Object.fromEntries(Object.entries(mapping).filter(([alias, model]) => NAME.test(alias) && Predicate.isString(model) && MODEL.test(model))) : null;

/** The named fields the section has: a bench run's has no arena region. */
const pick = (section: Json | undefined, ...keys: ReadonlyArray<string>): Fields => (isFields(section) ? Object.fromEntries(keys.flatMap((key) => (key in section ? [[key, section[key] ?? null]] : []))) : {});

const field = (section: Json | undefined, key: string): Json | undefined => (isFields(section) ? section[key] : undefined);

/** The trial description as the export carries it. */
const describedPart = (description: Fields, raw: boolean): Fields => {
	const settings = description["agent"];
	const client = description["client"];
	const tools = field(settings, "tools");
	const knowledge = field(settings, "knowledge");

	return {
		set: description["set"] ?? null,
		server: pick(description["server"], "paper", "telemetry_plugin", "telemetry_plugin_sha256"),
		client: { ...pick(client, "minecraft", "mod", "mod_sha256", "renderer", "fov", "gamma"), frame: scalars(field(client, "frame")) },
		agent: isFields(settings)
			? {
					...pick(settings, "image_id", "main_model"),
					models: models(settings["models"]),
					tools: isFields(tools) ? { available: names(tools["available"]), disabled: names(tools["disabled"]) } : null,
					resources: scalars(settings["resources"]),
					pause: scalars(settings["pause"]),
					switches: scalars(settings["switches"]),
					knowledge: isFields(knowledge) ? pick(knowledge, "seedSha256") : null,
					args: raw ? (settings["args"] ?? []) : flags(texts(settings["args"])),
				}
			: null,
		verifier: description["verifier"] ?? null,
		restoration: pick(description["restoration"], "method", "region", "world_settings"),
	};
};

/**
 * The fields of the record that the export carries, each taken by name; a field the record gains later stays out until it is added here. Free text shows in full only when `raw`:
 * else a label not in `LABELS` is its digest, also in the run id, flags are those `flags` keeps, and a failure's message is left out.
 */
export const exported = (record: RunRecord, source: Fields, raw: boolean): Fields => {
	const agent = record.agent;
	const shownLabel = raw ? agent.label : labelShown(agent.label);
	const runId = record.trial.run_id.endsWith(`-${agent.label}`) ? record.trial.run_id.slice(0, record.trial.run_id.length - agent.label.length) + shownLabel : record.trial.run_id;

	const base = {
		schema_version: record.schema_version,
		outcome: record.outcome,
		backfilled: record.backfilled,
		task: pick(source["task"], "id", "name", "scenario", "family", "seed", "scene_digest", "objective", "cap_s", "version"),
		agent: {
			...pick(source["agent"], "name", "version", "commit", "dirty", "diff_sha256", "untracked_sha256"),
			label: shownLabel,
			models: models(agent.models),
			switches: scalars(field(source["agent"], "switches")),
			source_frame_size: scalars(field(source["agent"], "source_frame_size")),
			args: raw ? [...agent.args] : flags(agent.args),
		},
		trial: { ...pick(source["trial"], "set", "player", "started_at", "ended_at"), run_id: runId },
	};

	const description = source["description"];
	const projection = isFields(description) ? { ...base, description: describedPart(description, raw) } : base;


	if (record.outcome === "failed") {
		const kind = NAME.test(record.failure.type) ? record.failure.type : "Exception";

		return { ...projection, failure: { type: kind, message: raw ? record.failure.message : `${kind}: the attempt ended without a score; its message is left out (--include-raw adds it)` } };
	}

	const { verifier, validity, usage } = source;
	const outcome = record.validity.agent_outcome;

	return {
		...projection,
		verifier: { ...pick(verifier, "end", "done", "time_to_done_s", "run_s", "deaths", "region", "left_region", "left_region_s"), rewards: scalars(field(verifier, "rewards")), milestones: scalars(field(verifier, "milestones")) },
		validity: {
			...pick(validity, "status", "paused_s", "unresumed_wait", "rate_limited_calls"),
			client_options_changed: names(field(validity, "client_options_changed") ?? []),
			agent_outcome: outcome === null || AGENT_OUTCOMES.includes(outcome) ? outcome : "other",
		},
		usage: isFields(usage)
			? {
					...pick(usage, "cost_usd", "mind_turns", "inputs_applied", "inputs_refused", "papercuts"),
					...pick(usage, "bash_commands", "executions"),
					tokens: pick(usage["tokens"], "input", "output", "cache_read", "cache_write"),
					model_calls: scalars(usage["model_calls"]),
				}
			: null,
	};
};

/** Python's `str()` of a JSON value in a message. */
const pythonText = (value: Json | undefined): string => {
	if (value === undefined || value === null) return "None";

	if (Predicate.isBoolean(value)) return value ? "True" : "False";

	if (value instanceof PythonFloat) return pythonFloat(value.value);

	return Predicate.isString(value) ? value : JSON.stringify(value);
};

const number = (value: Json | undefined): number => {
	if (value instanceof PythonFloat) return value.value;

	return Predicate.isNumber(value) || Predicate.isBigInt(value) ? Number(value) : 0;
};

/** Python's `+`: an int unless a float takes part. */
const plus = (left: Json | undefined, right: Json | undefined): Json => (left instanceof PythonFloat || right instanceof PythonFloat ? new PythonFloat(number(left) + number(right)) : number(left) + number(right));

/** The agent's main model as "route/model": the alias its description names, else `main`. */
const mainModel = (shown: Fields): Json => {
	const settings = field(shown["description"], "agent");
	const alias = field(settings, "main_model");
	const chosen = Predicate.isString(alias) && alias !== "" ? alias : "main";

	return field(field(shown["agent"], "models"), chosen) ?? null;
};

const modelInfo = (model: Json): Json => {
	if (!Predicate.isString(model)) return null;
	const cut = model.lastIndexOf("/");

	return { name: model.slice(cut + 1), provider: cut === -1 ? "" : model.slice(0, cut) };
};

const isValid = (shown: Fields): boolean => shown["outcome"] === "scored" && field(shown["validity"], "status") === "ok";

const exceptionInfo = (shown: Fields): Json => {
	const validity = shown["validity"];
	const failure = shown["failure"];
	const ended = field(shown["trial"], "ended_at") ?? null;
	const info = (kind: Json, message: string): Json => ({ exception_type: kind, exception_message: message, exception_traceback: "", occurred_at: ended });

	if (shown["outcome"] === "failed") return info(field(failure, "type") ?? null, pythonText(field(failure, "message")));

	if (isValid(shown)) return null;

	if (field(validity, "status") === OPTIONS_CHANGED_STATUS) {
		const changed = field(validity, "client_options_changed");

		return info(OPTIONS_CHANGED, `client options changed from the template or from before the run: ${Array.isArray(changed) ? changed.map(pythonText).join(", ") : ""}`);
	}

	return info(
		RATE_LIMITED,
		`${pythonText(field(validity, "status"))}: ${pythonText(field(validity, "rate_limited_calls"))} refused model calls, agent outcome ${pythonText(field(validity, "agent_outcome"))}, unresumed wait ${pythonText(field(validity, "unresumed_wait"))}`,
	);
};

/** Tokens as Harbor counts them: input includes the cache reads and writes, and cache counts the reads. */
const agentResult = (shown: Fields): Json => {
	if (shown["outcome"] === "failed") return null;
	const usage = shown["usage"];
	const metadata = { validity: shown["validity"] ?? null };

	if (!isFields(usage)) return { metadata };
	const tokens = usage["tokens"];
	const rest = Object.fromEntries(Object.entries(usage).filter(([key]) => key !== "cost_usd" && key !== "tokens"));

	return {
		n_input_tokens: plus(plus(field(tokens, "input"), field(tokens, "cache_read")), field(tokens, "cache_write")),
		n_cache_tokens: field(tokens, "cache_read") ?? null,
		n_output_tokens: field(tokens, "output") ?? null,
		cost_usd: usage["cost_usd"] ?? null,
		metadata: { ...metadata, cache_write_tokens: field(tokens, "cache_write") ?? null, ...rest },
	};
};

const trialConfig = (shown: Fields, jobName: string, jobId: string): Fields => {
	const { task, agent, trial, description } = shown;
	const described = isFields(description) ? ["server", "client", "verifier", "restoration"].map((key) => [key, description[key] ?? null] as const) : [];
	const environment = Object.fromEntries([["set", field(trial, "set") ?? null], ["player", field(trial, "player") ?? null], ...described]);
	const settings = isFields(description) ? [["settings", description["agent"] ?? null] as const] : [];
	const kwargs = Object.fromEntries([...Object.entries(isFields(agent) ? agent : {}).filter(([key]) => key !== "name" && key !== "version"), ...settings]);
	const human = field(agent, "name") === "human";

	return {
		task: { name: field(task, "id") ?? null, ref: field(task, "version") ?? null, source: field(task, "family") ?? null },
		trial_name: field(trial, "run_id") ?? null,
		trials_dir: jobName,
		agent: { name: field(agent, "name") ?? null, model_name: mainModel(shown), override_timeout_sec: field(task, "cap_s") ?? null, kwargs },
		environment: human ? { kwargs: { note: HUMAN_ENVIRONMENT, ...environment } } : { type: "podman", kwargs: environment },
		job_id: jobId,
	};
};

/** RFC 4122 version 5: the SHA-1 of the namespace's bytes and the name. */
export const uuid5 = (namespace: string, name: string): string => {
	const bytes = createHash("sha1").update(Buffer.from(namespace.replaceAll("-", ""), "hex")).update(name).digest().subarray(0, 16);
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = bytes.toString("hex");

	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

const trialResult = (shown: Fields, jobName: string, jobId: string): Fields => {
	const { task, agent, trial, verifier } = shown;
	const runId = String(field(trial, "run_id"));
	const version = field(agent, "version");

	return {
		id: uuid5(IDS, runId),
		task_name: field(task, "id") ?? null,
		trial_name: runId,
		trial_uri: `${jobName}/${runId}`,
		task_id: { org: field(task, "scenario") ?? null, name: field(task, "name") ?? null, ref: field(task, "version") ?? null },
		source: field(task, "family") ?? null,
		task_checksum: field(task, "version") ?? null,
		config: trialConfig(shown, jobName, jobId),
		agent_info: { name: field(agent, "name") ?? null, version: Predicate.isString(version) && version !== "" ? version : "unknown", model_info: modelInfo(mainModel(shown)) },
		agent_result: agentResult(shown),
		verifier_result: isValid(shown) ? { rewards: field(verifier, "rewards") ?? null } : null,
		exception_info: exceptionInfo(shown),
		started_at: field(trial, "started_at") ?? null,
		finished_at: field(trial, "ended_at") ?? null,
	};
};

type Rewards = Fields | null;

/** How `json.dumps` writes a reward value as a key: Python's dict keys 1, 1.0 and True are one key, shown as the first. */
const rewardKey = (value: Json): string => {
	if (Predicate.isBoolean(value)) return value ? "true" : "false";

	return value === null ? "null" : pythonText(value);
};

/** Harbor's `Mean` metric: one `mean` when the trials have one reward name, else a mean per name, a missing reward counting 0. */
const mean = (rewards: ReadonlyArray<Rewards>): Fields => {
	const rewardNames = [...new Set(rewards.flatMap((reward) => (reward === null ? [] : Object.keys(reward))))].toSorted(byText);

	if (rewardNames.length <= 1) return { mean: new PythonFloat(sum(rewards.map((reward) => (reward === null ? 0 : number(Object.values(reward)[0])))) / rewards.length) };

	return Object.fromEntries(rewardNames.map((name) => [name, new PythonFloat(sum(rewards.map((reward) => number(reward?.[name]))) / rewards.length)]));
};

interface EvalStats {
	n_trials: number;
	n_errors: number;
	metrics: Json[];
	pass_at_k: Fields;
	reward_stats: Map<string, Map<number, { readonly key: string; readonly trials: string[] }>>;
	exception_stats: Map<string, string[]>;
}

const TOTALS = ["n_input_tokens", "n_cache_tokens", "n_output_tokens", "cost_usd"] as const;

/** Harbor's `JobStats` of the trials, as `JobStats.from_trial_results` counts them, with each evaluation's `mean`. pass@k is left empty. */
const jobStats = (results: ReadonlyArray<Fields>): Fields => {
	const evals = new Map<string, EvalStats>();
	const rewards = new Map<string, Rewards[]>();
	const totals = new Map<string, Json>(TOTALS.map((name) => [name, null]));

	for (const result of results) {
		const info = result["agent_info"];
		const model = field(info, "model_info");
		const key = [field(info, "name"), ...(isFields(model) ? [field(model, "name")] : []), result["source"]].map(pythonText).join("__");
		const stats = evals.get(key) ?? { n_trials: 0, n_errors: 0, metrics: [], pass_at_k: {}, reward_stats: new Map(), exception_stats: new Map() };
		evals.set(key, stats);
		const verified = result["verifier_result"];
		const given = field(verified, "rewards");
		rewards.set(key, [...(rewards.get(key) ?? []), isFields(verified) && isFields(given) ? given : null]);

		if (isFields(verified) && isFields(given)) {
			stats.n_trials += 1;

			for (const [name, value] of Object.entries(given)) {
				const byValue = stats.reward_stats.get(name) ?? new Map();
				stats.reward_stats.set(name, byValue);
				const seen = byValue.get(number(value)) ?? { key: rewardKey(value), trials: [] };
				byValue.set(number(value), seen);
				seen.trials.push(String(result["trial_name"]));
			}
		}

		const exception = result["exception_info"];

		if (isFields(exception)) {
			stats.n_errors += 1;
			const kind = pythonText(exception["exception_type"]);
			stats.exception_stats.set(kind, [...(stats.exception_stats.get(kind) ?? []), String(result["trial_name"])]);
		}

		for (const name of TOTALS) {
			const value = field(result["agent_result"], name);

			if (value !== undefined && value !== null) totals.set(name, plus(totals.get(name) ?? 0, value));
		}
	}

	return {
		n_completed_trials: results.length,
		n_errored_trials: results.filter((result) => isFields(result["exception_info"])).length,
		n_running_trials: 0,
		n_pending_trials: 0,
		n_cancelled_trials: 0,
		n_retries: 0,
		evals: Object.fromEntries(
			[...evals].map(([key, stats]) => [
				key,
				{
					...stats,
					metrics: [mean(rewards.get(key) ?? [])],
					exception_stats: Object.fromEntries(stats.exception_stats),
					reward_stats: Object.fromEntries([...stats.reward_stats].map(([name, byValue]) => [name, Object.fromEntries([...byValue.values()].map(({ key: shown, trials }) => [shown, trials]))])),
				},
			]),
		),
		...Object.fromEntries(totals),
	};
};

const pythonNumber = (item: Json): Json | ReturnType<typeof JSON.rawJSON> => {
	if (item instanceof PythonFloat) return JSON.rawJSON(pythonFloat(item.value));

	return Predicate.isBigInt(item) ? JSON.rawJSON(item.toString()) : item;
};

/** Python's `json.dumps(value, indent=2)` text: ints and floats as Python writes them, non-ASCII escaped, so `scrub` reads the same text. */
export const jsonText = (value: Json): string =>
	`${JSON.stringify(value, (_key, item: Json) => pythonNumber(item), 2).replace(/[\u0080-\uffff]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`;

export class JobDirectoryTaken extends Schema.TaggedError<JobDirectoryTaken>()("JobDirectoryTaken", { path: Schema.String }) {
	override get message(): string {
		return `${this.path} is not empty and is not a job export-harbor wrote; give a new or empty directory`;
	}
}

interface Trial {
	readonly runDir: string;
	readonly record: RunRecord;
	readonly source: Fields;
}

/** Writes one trial's directory and returns its Harbor result. */
const writeTrial = (trial: Trial, jobDir: string, jobId: string, includeRaw: boolean, scrub: (text: string) => string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const shown = exported(trial.record, trial.source, includeRaw);
		const trialDir = join(jobDir, String(field(shown["trial"], "run_id")));
		const writeText = (path: string, text: string) => fs.writeFileString(path, scrub(text));
		const writeJson = (path: string, value: Json) => writeText(path, jsonText(value));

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

		if (isValid(shown)) yield* writeJson(join(trialDir, "verifier", "reward.json"), field(shown["verifier"], "rewards") ?? null);

		if (shown["outcome"] === "scored") yield* writeJson(join(trialDir, "verifier", "test-stdout.txt"), { verifier: shown["verifier"] ?? null, validity: shown["validity"] ?? null });
		yield* writeJson(join(trialDir, "artifacts", RECORD), shown);
		yield* writeJson(join(trialDir, "artifacts", "manifest.json"), [{ source: RECORD_FILE, destination: RECORD, type: "file", status: "ok" }]);
		yield* writeJson(join(trialDir, "config.json"), result["config"] ?? null);
		yield* writeJson(join(trialDir, "result.json"), result);

		return result;
	});

/** First-seen distinct values, compared by their JSON text. */
const distinct = (values: ReadonlyArray<Json>): Json[] => [...new Map(values.map((value) => [jsonText(value), value])).values()];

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
		const jobId = uuid5(IDS, trials.map((trial) => trial.record.trial.run_id).toSorted(byText).join(" "));
		const results: Fields[] = [];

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
		const writeJson = (name: string, value: Json) => fs.writeFileString(join(jobDir, name), scrub(jsonText(value)));
		yield* writeJson("config.json", {
			job_name: basename(jobDir),
			jobs_dir: ".",
			environment: configs.every((config) => field(field(config, "environment"), "type") === "podman") ? { type: "podman" } : { kwargs: { note: "per trial" } },
			agents: distinct(configs.map((config) => ({ name: field(field(config, "agent"), "name") ?? null, model_name: field(field(config, "agent"), "model_name") ?? null }))),
			tasks: distinct(configs.map((config) => field(config, "task") ?? null)),
		});
		const starts = results.map((result) => String(result["started_at"])).toSorted(byText);
		const ends = results.map((result) => String(result["finished_at"])).toSorted(byText);
		yield* writeJson("result.json", { id: jobId, started_at: starts[0] ?? null, finished_at: ends.at(-1) ?? null, n_total_trials: results.length, stats: jobStats(results) });

		return skipped;
	});
