import { createHash } from "node:crypto";
import { Predicate } from "effect";
import { fieldOf, isFields, PythonFloat, type PythonFields, type PythonJson } from "@lamo/core/json";
import { sum } from "@lamo/core/python-numbers";
import { byCodePoint, pythonStr } from "@lamo/core/python-text";

/** A trial's and a job's results in Harbor's format (`TrialResult`, `JobStats`), from a run as the export shows it. */

/** Namespace of the trial and job ids, so exporting a run again gives it the same id. */
export const IDS = "5d0f1c7e-8a52-4c1b-9a3e-6f2b7c41d9a0";

/** Harbor's exception for a refused model call: a rate-limited run is an errored trial with no reward. */
const RATE_LIMITED = "ApiRateLimitError";

/** A run whose client's guarded options differ from the template: an errored trial with no reward, not a model refusal. */
const OPTIONS_CHANGED = "ClientOptionsChanged";

const OPTIONS_CHANGED_STATUS = "options-changed";

/** A run whose agent could not act for too much of it, or applied no input (`statusOf` in `availability.ts`): an errored trial with no reward. */
const UNAVAILABLE = "AgentUnavailable";

const UNAVAILABLE_STATUSES = ["unavailable", "no-play"];

/** A run whose player started outside the task's world (#255): an errored trial with no reward. */
const OFF_WORLD = "OffTaskWorld";

/** A run whose server telemetry lost events (#329), so its world check cannot be trusted: an errored trial with no reward. */
const TELEMETRY_LOST = "TelemetryLost";

/** Harbor has no environment type for a human at a Minecraft client, so a human trial names none and Harbor reads its default. */
export const HUMAN_ENVIRONMENT = "none: a human played at a Minecraft client";

const number = (value: PythonJson | undefined): number => {
	if (value instanceof PythonFloat) return value.value;

	return Predicate.isNumber(value) || Predicate.isBigInt(value) ? Number(value) : 0;
};

/** Python's `+`: an int unless a float takes part. */
const plus = (left: PythonJson | undefined, right: PythonJson | undefined): PythonJson =>
	left instanceof PythonFloat || right instanceof PythonFloat ? new PythonFloat(number(left) + number(right)) : number(left) + number(right);

/** The agent's main model as "route/model": the alias its description names, else `main`. */
const mainModel = (shown: PythonFields): PythonJson => {
	const settings = fieldOf(shown["description"], "agent");
	const alias = fieldOf(settings, "main_model");
	const chosen = Predicate.isString(alias) && alias !== "" ? alias : "main";

	return fieldOf(fieldOf(shown["agent"], "models"), chosen) ?? null;
};

const modelInfo = (model: PythonJson): PythonJson => {
	if (!Predicate.isString(model)) return null;
	const cut = model.lastIndexOf("/");

	return { name: model.slice(cut + 1), provider: cut === -1 ? "" : model.slice(0, cut) };
};

export const isValid = (shown: PythonFields): boolean => shown["outcome"] === "scored" && fieldOf(shown["validity"], "status") === "ok";

const exceptionInfo = (shown: PythonFields): PythonJson => {
	const validity = shown["validity"];
	const failure = shown["failure"];
	const ended = fieldOf(shown["trial"], "ended_at") ?? null;
	const info = (kind: PythonJson, message: string): PythonJson => ({ exception_type: kind, exception_message: message, exception_traceback: "", occurred_at: ended });

	if (shown["outcome"] === "failed") return info(fieldOf(failure, "type") ?? null, pythonStr(fieldOf(failure, "message")));

	if (isValid(shown)) return null;

	if (fieldOf(validity, "status") === OPTIONS_CHANGED_STATUS) {
		const changed = fieldOf(validity, "client_options_changed");

		return info(OPTIONS_CHANGED, `client options changed from the template or from before the run: ${Array.isArray(changed) ? changed.map(pythonStr).join(", ") : ""}`);
	}

	if (fieldOf(validity, "status") === "telemetry-lost") return info(TELEMETRY_LOST, "the server's telemetry lost events");

	if (fieldOf(validity, "status") === "off-world") return info(OFF_WORLD, "the player started outside the task's world");

	if (UNAVAILABLE_STATUSES.includes(String(fieldOf(validity, "status")))) {
		const availability = fieldOf(validity, "availability");

		return info(
			UNAVAILABLE,
			`${pythonStr(fieldOf(validity, "status"))}: available share ${pythonStr(fieldOf(availability, "available_share") ?? null)}, outages ${pythonStr(fieldOf(availability, "out_s") ?? null)}`,
		);
	}

	return info(
		RATE_LIMITED,
		`${pythonStr(fieldOf(validity, "status"))}: ${pythonStr(fieldOf(validity, "rate_limited_calls"))} refused model calls, agent outcome ${pythonStr(fieldOf(validity, "agent_outcome"))}, unresumed wait ${pythonStr(fieldOf(validity, "unresumed_wait"))}`,
	);
};

/** Tokens as Harbor counts them: input includes the cache reads and writes, and cache counts the reads. */
const agentResult = (shown: PythonFields): PythonJson => {
	if (shown["outcome"] === "failed") return null;
	const usage = shown["usage"];
	const metadata = { validity: shown["validity"] ?? null };

	if (!isFields(usage)) return { metadata };
	const tokens = usage["tokens"];
	const rest = Object.fromEntries(Object.entries(usage).filter(([key]) => key !== "cost_usd" && key !== "tokens"));

	return {
		n_input_tokens: plus(plus(fieldOf(tokens, "input"), fieldOf(tokens, "cache_read")), fieldOf(tokens, "cache_write")),
		n_cache_tokens: fieldOf(tokens, "cache_read") ?? null,
		n_output_tokens: fieldOf(tokens, "output") ?? null,
		cost_usd: usage["cost_usd"] ?? null,
		metadata: { ...metadata, cache_write_tokens: fieldOf(tokens, "cache_write") ?? null, ...rest },
	};
};

const trialConfig = (shown: PythonFields, jobName: string, jobId: string): PythonFields => {
	const { task, agent, trial, description } = shown;
	const described = isFields(description) ? ["server", "client", "verifier", "restoration"].map((key) => [key, description[key] ?? null] as const) : [];
	const environment = Object.fromEntries([["set", fieldOf(trial, "set") ?? null], ["player", fieldOf(trial, "player") ?? null], ...described]);
	const settings = isFields(description) ? [["settings", description["agent"] ?? null] as const] : [];
	const kwargs = Object.fromEntries([...Object.entries(isFields(agent) ? agent : {}).filter(([key]) => key !== "name" && key !== "version"), ...settings]);
	const human = fieldOf(agent, "name") === "human";

	return {
		task: { name: fieldOf(task, "id") ?? null, ref: fieldOf(task, "version") ?? null, source: fieldOf(task, "family") ?? null },
		trial_name: fieldOf(trial, "run_id") ?? null,
		trials_dir: jobName,
		agent: { name: fieldOf(agent, "name") ?? null, model_name: mainModel(shown), override_timeout_sec: fieldOf(task, "cap_s") ?? null, kwargs },
		environment: human ? { kwargs: { note: HUMAN_ENVIRONMENT, ...environment } } : { type: "podman", kwargs: environment },
		job_id: jobId,
	};
};

/** RFC 4122 version 5: the SHA-1 of the namespace's bytes and the name. */
export const uuid5 = (namespace: string, name: string): string => {
	const bytes = createHash("sha1")
		.update(Buffer.from(namespace.replaceAll("-", ""), "hex"))
		.update(name)
		.digest()
		.subarray(0, 16);

	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = bytes.toString("hex");

	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

export const trialResult = (shown: PythonFields, jobName: string, jobId: string): PythonFields => {
	const { task, agent, trial, verifier } = shown;
	const runId = String(fieldOf(trial, "run_id"));
	const version = fieldOf(agent, "version");

	return {
		id: uuid5(IDS, runId),
		task_name: fieldOf(task, "id") ?? null,
		trial_name: runId,
		trial_uri: `${jobName}/${runId}`,
		task_id: { org: fieldOf(task, "scenario") ?? null, name: fieldOf(task, "name") ?? null, ref: fieldOf(task, "version") ?? null },
		source: fieldOf(task, "family") ?? null,
		task_checksum: fieldOf(task, "version") ?? null,
		config: trialConfig(shown, jobName, jobId),
		agent_info: { name: fieldOf(agent, "name") ?? null, version: Predicate.isString(version) && version !== "" ? version : "unknown", model_info: modelInfo(mainModel(shown)) },
		agent_result: agentResult(shown),
		verifier_result: isValid(shown) ? { rewards: fieldOf(verifier, "rewards") ?? null } : null,
		exception_info: exceptionInfo(shown),
		started_at: fieldOf(trial, "started_at") ?? null,
		finished_at: fieldOf(trial, "ended_at") ?? null,
	};
};

type Rewards = PythonFields | null;

/** How `json.dumps` writes a reward value as a key: Python's dict keys 1, 1.0 and True are one key, shown as the first. */
const rewardKey = (value: PythonJson): string => {
	if (Predicate.isBoolean(value)) return value ? "true" : "false";

	return value === null ? "null" : pythonStr(value);
};

/** Harbor's `Mean` metric: one `mean` when the trials have one reward name, else a mean per name, a missing reward counting 0. */
const mean = (rewards: ReadonlyArray<Rewards>): PythonFields => {
	const rewardNames = [...new Set(rewards.flatMap((reward) => (reward === null ? [] : Object.keys(reward))))].toSorted(byCodePoint);

	if (rewardNames.length <= 1) return { mean: new PythonFloat(sum(rewards.map((reward) => (reward === null ? 0 : number(Object.values(reward)[0])))) / rewards.length) };

	return Object.fromEntries(rewardNames.map((name) => [name, new PythonFloat(sum(rewards.map((reward) => number(reward?.[name]))) / rewards.length)]));
};

interface EvalStats {
	n_trials: number;
	n_errors: number;
	metrics: PythonJson[];
	pass_at_k: PythonFields;
	reward_stats: Map<string, Map<number, { readonly key: string; readonly trials: string[] }>>;
	exception_stats: Map<string, string[]>;
}

const TOTALS = ["n_input_tokens", "n_cache_tokens", "n_output_tokens", "cost_usd"] as const;

/** Harbor's `JobStats` of the trials, as `JobStats.from_trial_results` counts them, with each evaluation's `mean`. pass@k is left empty. */
export const jobStats = (results: ReadonlyArray<PythonFields>): PythonFields => {
	const evals = new Map<string, EvalStats>();
	const rewards = new Map<string, Rewards[]>();
	const totals = new Map<string, PythonJson>(TOTALS.map((name) => [name, null]));

	for (const result of results) {
		const info = result["agent_info"];
		const model = fieldOf(info, "model_info");
		const key = [fieldOf(info, "name"), ...(isFields(model) ? [fieldOf(model, "name")] : []), result["source"]].map(pythonStr).join("__");
		const stats = evals.get(key) ?? { n_trials: 0, n_errors: 0, metrics: [], pass_at_k: {}, reward_stats: new Map(), exception_stats: new Map() };
		evals.set(key, stats);
		const verified = result["verifier_result"];
		const given = fieldOf(verified, "rewards");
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
			const kind = pythonStr(exception["exception_type"]);
			stats.exception_stats.set(kind, [...(stats.exception_stats.get(kind) ?? []), String(result["trial_name"])]);
		}

		for (const name of TOTALS) {
			const value = fieldOf(result["agent_result"], name);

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
