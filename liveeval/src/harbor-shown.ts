import { createHash } from "node:crypto";
import { Predicate } from "effect";
import { fieldOf, isFields, PythonFloat, type PythonFields, type PythonJson } from "@lamo/core/json";
import type { RunRecord } from "./run-record.ts";
import { DIGIT, MODEL, NAME, whole } from "./harbor-scrub.ts";

/** What the Harbor export shows of a run record: without `--include-raw`, only the fields and values that cannot carry an operator's own text. */

/** Labels shown as they are; any other is the operator's own text, shown as its digest. */
const LABELS = ["programming", "human"];

/** The agent outcomes shown as they are; `spend-capped` ends runs from before spend caps were dropped. */
const AGENT_OUTCOMES = ["time", "finished", "stopped", "rate-limited", "spend-capped"];

/** The agent flags shown without `--include-raw` (`sandbox/src/cli.ts`), and the values each takes. */
const AGENT_FLAGS: ReadonlyMap<string, RegExp> = new Map([
	["--model", NAME],
	["--disable-tool", NAME],
	["--max-pause-minutes", whole(String.raw`${DIGIT}+(?:\.${DIGIT}+)?`)],
	["--seconds", whole(String.raw`${DIGIT}+(?:\.${DIGIT}+)?`)],
]);

/** The agent flags of `AGENT_FLAGS` with values they take; anything else, which may be any text, is left out. */
const flags = (args: ReadonlyArray<string>): string[] =>
	args.flatMap((arg, index) => {
		const value = args[index + 1];

		return AGENT_FLAGS.get(arg)?.test(value ?? "") === true && value !== undefined ? [arg, value] : [];
	});

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const labelShown = (text: string): string => (LABELS.includes(text) ? text : `label-${sha256(text).slice(0, 8)}`);

const isScalar = (value: PythonJson): boolean => value === null || Predicate.isBoolean(value) || Predicate.isNumber(value) || Predicate.isBigInt(value) || value instanceof PythonFloat;

/** The entries of a map whose keys the record does not fix (switches, limits, counts) that have a plain name and a number, flag or null. */
const scalars = (mapping: PythonJson | undefined): PythonJson => (isFields(mapping) ? Object.fromEntries(Object.entries(mapping).filter(([key, value]) => NAME.test(key) && isScalar(value))) : null);

const names = (values: PythonJson | undefined): PythonJson => (Array.isArray(values) ? values.filter((value): value is string => Predicate.isString(value) && NAME.test(value)) : []);

const texts = (values: PythonJson | undefined): string[] => (Array.isArray(values) ? values.filter(Predicate.isString) : []);

const models = (mapping: PythonJson | undefined): PythonJson =>
	isFields(mapping) ? Object.fromEntries(Object.entries(mapping).filter(([alias, model]) => NAME.test(alias) && Predicate.isString(model) && MODEL.test(model))) : null;

/** The named fields the section has: a bench run's has no arena region. */
const pick = (section: PythonJson | undefined, ...keys: ReadonlyArray<string>): PythonFields =>
	isFields(section) ? Object.fromEntries(keys.flatMap((key) => (key in section ? [[key, section[key] ?? null]] : []))) : {};

/** The trial description as the export carries it. */
const describedPart = (description: PythonFields, raw: boolean): PythonFields => {
	const settings = description["agent"];
	const client = description["client"];
	const tools = fieldOf(settings, "tools");
	const knowledge = fieldOf(settings, "knowledge");

	return {
		set: description["set"] ?? null,
		server: pick(description["server"], "paper", "telemetry_plugin", "telemetry_plugin_sha256"),
		client: { ...pick(client, "minecraft", "mod", "mod_sha256", "renderer", "fov", "gamma"), frame: scalars(fieldOf(client, "frame")) },
		agent: isFields(settings)
			? {
					...pick(settings, "image_id", "main_model"),
					models: models(settings["models"]),
					tools: isFields(tools) ? { available: names(tools["available"]), disabled: names(tools["disabled"]) } : null,
					resources: scalars(settings["resources"]),
					pause: scalars(settings["pause"]),
					switches: scalars(settings["switches"]),
					knowledge: isFields(knowledge) ? pick(knowledge, "seedSha256", "wikiSha256") : null,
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
export const exported = (record: RunRecord, source: PythonFields, raw: boolean): PythonFields => {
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
			switches: scalars(fieldOf(source["agent"], "switches")),
			source_frame_size: scalars(fieldOf(source["agent"], "source_frame_size")),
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
		verifier: {
			...pick(verifier, "end", "done", "time_to_done_s", "run_s", "deaths", "region", "left_region", "left_region_s"),
			rewards: scalars(fieldOf(verifier, "rewards")),
			milestones: scalars(fieldOf(verifier, "milestones")),
		},
		validity: {
			...pick(validity, "status", "paused_s", "unresumed_wait", "rate_limited_calls"),
			client_options_changed: names(fieldOf(validity, "client_options_changed") ?? []),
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
