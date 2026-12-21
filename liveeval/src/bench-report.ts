import { fmean, round } from "@lamo/core/python-numbers";
import { byCodePoint } from "@lamo/core/python-text";
import { comparison, missingTeamSettings, type CodeMetrics, digest, encodeDescription, type RecordJson, type RunRecord, type Scored } from "./run-record.ts";

interface BenchTask {
	readonly name: string;
	readonly joined?: string;
}

/** The bench tasks as `bench-tasks.ts` names them. The original twelve are always required; a task added later has the UTC date it joined, and a condition is judged on the tasks that had joined by its first attempt. */
export const BENCH: ReadonlyArray<BenchTask> = [...["T1", "T3", "T4", "T5", "T6", "T7", "T8", "T9a", "T9b", "T10", "T11", "T12"].map((name) => ({ name })), { name: "T13", joined: "2026-10-28" }];

export const BENCH_TASKS: ReadonlyArray<string> = BENCH.map(({ name }) => name);

/** The parts of a bench run's trial description that follow its task: they split tasks, not conditions. */
const TASK_OWN = ["verifier", "restoration"] as const;

/** What `codeMeans` averages, by name: a number from a run's code metrics, or `null` or `undefined` where the run lacks it. */
const MEAN_CODE_METRICS: ReadonlyArray<readonly [name: string, of: (metrics: CodeMetrics) => number | null | undefined]> = [
	["executions", (metrics) => metrics.executions],
	["distinct_programs", (metrics) => metrics.distinct_programs],
	["reruns", (metrics) => metrics.reruns],
	["lines_left", (metrics) => metrics.lines_left],
	["game_requests", (metrics) => metrics.game_requests],
	["program_s", (metrics) => metrics.program_s],
	["turn_s", (metrics) => metrics.turn_s],
	["idle_s", (metrics) => metrics.idle_s],
	["main_turn_s", (metrics) => metrics.main_turn_s],
	["main_turns", (metrics) => metrics.model_latency?.["main_turn"]?.count],
	["main_turn_p50_ms", (metrics) => metrics.model_latency?.["main_turn"]?.p50],
	["main_turn_p90_ms", (metrics) => metrics.model_latency?.["main_turn"]?.p90],
	["main_turn_share", (metrics) => metrics.time_share?.["main_turn"]],
	["bash_share", (metrics) => metrics.time_share?.["bash"]],
	["compaction_share", (metrics) => metrics.time_share?.["compaction"]],
	["game_action_share", (metrics) => metrics.time_share?.["game_action"]],
	["ai_call_s", (metrics) => metrics.ai_call_s],
	["ai_calls", (metrics) => metrics.model_latency?.["ai_call"]?.count],
	["ai_call_p50_ms", (metrics) => metrics.model_latency?.["ai_call"]?.p50],
	["ai_call_p90_ms", (metrics) => metrics.model_latency?.["ai_call"]?.p90],
];

interface Tally {
	readonly capS: number;
	readonly attempts: RunRecord[];
	readonly valid: Scored[];
}

export interface Counts {
	readonly scheduled: null;
	readonly attempted: number;
	readonly scored: number;
	readonly valid: number;
	readonly completed: number;
	readonly excluded: number;
	readonly infrastructure_failures: Readonly<Record<string, number>>;
	readonly invalid_scores: Readonly<Record<string, number>>;
	readonly game_failures: number;
}

export interface TaskSummary {
	readonly counts: Counts;
	readonly runs: number;
	readonly peak_rate_per_min?: number;
	readonly log_peak_rate?: number;
	readonly success_rate?: number;
	readonly rmst_s?: number;
	readonly time_score?: number;
}

export interface Condition {
	readonly agent: string;
	readonly trial: string;
	readonly tasks: Readonly<Record<string, TaskSummary>>;
	readonly counts: Counts;
	readonly headline: "complete" | "incomplete";
	readonly bench: string;
	readonly missing_tasks: ReadonlyArray<string>;
	readonly unscored_tasks: ReadonlyArray<string>;
	readonly bench_score: number | null;
	readonly time_score: number | null;
	readonly code?: Readonly<Record<string, number>>;
}

export interface BenchReport {
	readonly conditions: ReadonlyArray<Condition>;
}

const isValid = (record: RunRecord): record is Scored => record.outcome === "scored" && record.validity.status === "ok";

const sortedCounts = (reasons: ReadonlyArray<string>): Record<string, number> => {
	const counts = new Map<string, number>();

	for (const reason of reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1);

	return Object.fromEntries([...counts].toSorted(([left], [right]) => byCodePoint(left, right)));
};

const countsOf = (records: ReadonlyArray<RunRecord>): Counts => {
	const valid = records.filter(isValid);

	return {
		scheduled: null,
		attempted: records.length,
		scored: records.filter((record) => record.outcome === "scored").length,
		valid: valid.length,
		completed: valid.filter((record) => record.verifier.done).length,
		excluded: records.length - valid.length,
		infrastructure_failures: sortedCounts(records.flatMap((record) => (record.outcome === "failed" ? [record.failure.type] : []))),
		invalid_scores: sortedCounts(records.flatMap((record) => (record.outcome === "scored" && record.validity.status !== "ok" ? [record.validity.status] : []))),
		game_failures: valid.filter((record) => !record.verifier.done && !("peak_rate" in record.verifier.rewards)).length,
	};
};

/** Restricted mean time to done: a run that never got there counts at the cap. */
const rmst = (times: ReadonlyArray<number | null>, capS: number): number => fmean(times.map((done) => (done === null ? capS : Math.min(done, capS))));

const summary = (tally: Tally): TaskSummary => {
	const totals = { counts: countsOf(tally.attempts), runs: tally.valid.length };

	if (tally.valid.length === 0) return totals;

	const peakRates = tally.valid.flatMap((record) => {
		const rate = record.verifier.rewards["peak_rate"];

		return rate === undefined ? [] : [rate];
	});

	if (peakRates.length > 0) return { ...totals, peak_rate_per_min: round(fmean(peakRates), 3), log_peak_rate: round(fmean(peakRates.map(Math.log1p)), 3) };

	const restricted = rmst(
		tally.valid.map((record) => record.verifier.time_to_done_s),
		tally.capS,
	);

	const done = tally.valid.filter((record) => record.verifier.done).length;

	return { ...totals, success_rate: round(done / tally.valid.length, 3), rmst_s: round(restricted, 1), time_score: round(1 - restricted / tally.capS, 3) };
};

/** The mean of each of `MEAN_CODE_METRICS` over the valid runs that have it; a metric no run has is left out. */
const codeMeans = (tallies: ReadonlyArray<Tally>): Record<string, number> => {
	const runs: ReadonlyArray<CodeMetrics> = tallies.flatMap((tally) => tally.valid.flatMap((record) => (record.code === undefined ? [] : [record.code])));

	return Object.fromEntries(
		MEAN_CODE_METRICS.flatMap(([name, of]) => {
			const values = runs.flatMap((metrics) => of(metrics) ?? []);

			return values.length === 0 ? [] : [[name, round(fmean(values), 3)]];
		}),
	);
};

/** A bench run's condition: its agent version and its description without the parts that follow the task; each unknown is the run's own. */
const conditionOf = (record: RunRecord): readonly [agent: string, trial: string] => {
	const unknown = `unknown ${record.trial.run_id}`;
	const agent = record.agent.version || (record.agent.name === "human" ? "human" : unknown);

	if (record.description === undefined || missingTeamSettings(record) || comparison(record.description) === null) return [agent, unknown];
	const { agent_manifest: _manifest, verifier: _verifier, restoration: _restoration, ...conditions } = encodeDescription(record.description);

	return [agent, digest(conditions)];
};

const taskVersionOf = (record: RunRecord): string => {
	const description = record.description === undefined ? undefined : encodeDescription(record.description);
	const own: RecordJson[] = TASK_OWN.map((name) => description?.[name] ?? null);

	return digest([record.task.version, ...own]);
};

/** The tasks a condition whose first attempt started at `startedAt` had to score, and the bench's name for that set. */
interface BenchAt {
	readonly required: ReadonlyArray<string>;
	readonly label: string;
}

const benchAt = (startedAt: number): BenchAt => {
	const had = ({ joined }: BenchTask) => joined === undefined || Date.parse(joined) <= startedAt;
	const joined = BENCH.flatMap((task) => (had(task) ? [task.name] : []));
	const later = BENCH.flatMap((task) => (had(task) ? [] : [task.name]));

	return { required: joined, label: `${joined.length} tasks${later.length === 0 ? "" : ` (before ${later.join(", ")})`}` };
};

const byPair = (left: readonly [string, string], right: readonly [string, string]): number => byCodePoint(left[0], right[0]) || byCodePoint(left[1], right[1]);

/**
 * Every supplied attempt at a bench task (`BENCH`; the micro-skill tasks are not in it), failed and invalid ones included, counted per condition and task version. Scores use valid runs only. A headline needs a valid score for every
 * bench task that had joined by the condition's first attempt, each supplied task version included. The records say nothing of a schedule, so `scheduled` is unknown rather than inferred.
 */
export const benchReport = (records: ReadonlyArray<RunRecord>): BenchReport => {
	const conditions = new Map<string, { readonly key: readonly [string, string]; readonly tallies: Map<string, { readonly key: readonly [string, string]; readonly tally: Tally }> }>();

	for (const record of records) {
		if (record.task.family !== "bench" || !BENCH_TASKS.includes(record.task.name)) continue;
		const key = conditionOf(record);
		const condition = conditions.get(JSON.stringify(key)) ?? { key, tallies: new Map() };
		conditions.set(JSON.stringify(key), condition);
		const taskKey = [record.task.name, taskVersionOf(record)] as const;
		const entry = condition.tallies.get(JSON.stringify(taskKey)) ?? { key: taskKey, tally: { capS: record.task.cap_s, attempts: [], valid: [] } };
		condition.tallies.set(JSON.stringify(taskKey), entry);
		entry.tally.attempts.push(record);

		if (isValid(record)) entry.tally.valid.push(record);
	}

	const shown = [...conditions.values()]
		.toSorted((left, right) => byPair(left.key, right.key))
		.map(({ key: [agent, trial], tallies }): Condition => {
			const entries = [...tallies.values()].toSorted((left, right) => byPair(left.key, right.key));
			const names = entries.map(({ key: [name] }) => name);

			const tasks = Object.fromEntries(
				entries.map(({ key: [name, version], tally }) => [names.filter((other) => other === name).length === 1 ? name : `${name}@${version.slice(0, 8)}`, summary(tally)]),
			);

			const goals = Object.values(tasks).flatMap((task) => (task.success_rate === undefined || task.time_score === undefined ? [] : [{ success: task.success_rate, time: task.time_score }]));
			const firstStart = Math.min(...entries.flatMap(({ tally }) => tally.attempts.map((attempt) => Date.parse(attempt.trial.started_at))));
			const { required, label } = benchAt(firstStart);
			const missing = required.filter((name) => !names.includes(name)).toSorted(byCodePoint);

			const unscored = Object.entries(tasks)
				.flatMap(([name, task]) => (task.runs === 0 ? [name] : []))
				.toSorted(byCodePoint);

			const complete = missing.length === 0 && unscored.length === 0 && !trial.startsWith("unknown ") && !agent.startsWith("unknown ");
			const scored = complete && goals.length > 0;
			const means = codeMeans(entries.map(({ tally }) => tally));

			const condition: Condition = {
				agent,
				trial,
				tasks,
				counts: countsOf(entries.flatMap(({ tally }) => tally.attempts)),
				headline: complete ? "complete" : "incomplete",
				bench: label,
				missing_tasks: missing,
				unscored_tasks: unscored,
				bench_score: scored ? round(fmean(goals.map((goal) => goal.success)), 3) : null,
				time_score: scored ? round(fmean(goals.map((goal) => goal.time)), 3) : null,
			};

			return Object.keys(means).length === 0 ? condition : { ...condition, code: means };
		});

	return { conditions: shown };
};
