import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Result, Schema } from "effect";
import { BENCH_TASKS, benchReport } from "../src/bench-report.ts";
import { taskNamed } from "../src/bench-tasks.ts";
import { RunRecord } from "../src/run-record.ts";
import { conditionsDigest, specOf } from "../src/run-spec.ts";
import { type Attempt, description, runRecord } from "./fixtures.ts";

const decode = Schema.decodeUnknownSync(RunRecord);

const PEAK_TASKS = ["T11", "T12"];

const AFTER_T13 = "2026-10-29T00:00:00.000Z";

const BEFORE_T13 = "2026-10-27T12:00:00.000Z";

const bench = (task: string, doneS: number | null, changes: Partial<Attempt> = {}) =>
	decode(
		runRecord({
			runId: `${task}-${changes.capS ?? 300}-${changes.version ?? "agent-1"}-${doneS}-${changes.status ?? "ok"}-${changes.description?.set ?? "lamo"}`,
			family: "bench",
			task,
			doneS,
			description: { ...description(), verifier: `bench-${task}`, restoration: { method: "world-template", world_settings: [] } },
			startedAt: AFTER_T13,
			...changes,
		}),
	);

const peak = (task: string, rate: number) => bench(task, null, { rewards: { peak_rate: rate }, capS: 900 });

test("a task shows its success rate, censored time and peak rate", () => {
	const [condition] = benchReport([bench("T1", 100), bench("T1", null), peak("T11", Math.E - 1)]).conditions;
	const { counts: _, ...table } = condition?.tasks["T1"] ?? { counts: undefined };
	expect(table).toEqual({ runs: 2, success_rate: 0.5, rmst_s: 200, time_score: 0.333 });
	expect(condition?.tasks["T11"]?.log_peak_rate).toBe(1);
	expect([condition?.headline, condition?.bench_score]).toEqual(["incomplete", null]);
});

test("excluded attempts are counted, with their reasons, and are not game failures", () => {
	const failed = runRecord({ runId: "failed", family: "bench", task: "T3", failure: { type: "ConnectionError", message: "offline" } });
	const records = [bench("T1", 10), bench("T1", null), bench("T1", 20, { status: "options-changed" }), decode(failed)];
	const [condition] = benchReport(records).conditions;
	expect(condition?.counts).toEqual({
		scheduled: null,
		attempted: 4,
		scored: 3,
		valid: 2,
		completed: 1,
		excluded: 2,
		infrastructure_failures: { ConnectionError: 1 },
		invalid_scores: { "options-changed": 1 },
		game_failures: 1,
	});
	expect([condition?.tasks["T3"]?.runs, condition?.unscored_tasks, condition?.bench_score]).toEqual([0, ["T3"], null]);
});

const everyTask = (doneS: number) => BENCH_TASKS.map((task) => (PEAK_TASKS.includes(task) ? peak(task, 1) : bench(task, doneS)));

test("a headline needs a valid score for every task, and averages the tasks", () => {
	const [complete] = benchReport(everyTask(10)).conditions;
	expect([complete?.headline, complete?.bench_score, complete?.missing_tasks]).toEqual(["complete", 1, []]);
	const [averaged] = benchReport([...everyTask(150), bench("T1", null)]).conditions;
	const goals = Object.values(averaged?.tasks ?? {}).flatMap((task) => (task.success_rate === undefined ? [] : [task.success_rate]));
	expect(averaged?.bench_score).toBe(Math.round((goals.reduce((total, rate) => total + rate, 0) / goals.length) * 1000) / 1000);
	expect(averaged?.bench_score).toBeLessThan(1);
	const records = everyTask(10).map((record, index) => (index === 0 ? bench("T1", 10, { status: "rate-limited" }) : record));
	const [invalid] = benchReport(records).conditions;
	expect([invalid?.headline, invalid?.time_score, invalid?.unscored_tasks]).toEqual(["incomplete", null, ["T1"]]);
});

test("a micro-skill task's records are not in the bench report", () => {
	const [plain] = benchReport(everyTask(10)).conditions;
	const [withMicro] = benchReport([...everyTask(10), bench("M1", 10), bench("M2", null)]).conditions;
	expect([withMicro?.headline, withMicro?.bench_score, withMicro?.time_score]).toEqual(["complete", plain?.bench_score, plain?.time_score]);
	expect(withMicro?.unscored_tasks).toEqual([]);
	expect(Object.keys(withMicro?.tasks ?? {})).toEqual(Object.keys(plain?.tasks ?? {}));
	expect(withMicro?.counts).toEqual(plain?.counts);
	expect(benchReport([bench("M1", 10)]).conditions).toEqual([]);
});

test("one spec played on every bench task is one complete condition, each task at its own time cap", () => {
	const records = BENCH_TASKS.map((task) => {
		const spec = Result.getOrThrow(specOf({ play: { kind: "bench", task, seed: 0 } }, "bench.json"));
		const capS = taskNamed(task)?.cap_s ?? 0;
		const played = { ...spec, seconds: spec.seconds ?? capS };
		const peakTask = PEAK_TASKS.includes(task);

		return bench(task, peakTask ? null : 10, {
			capS,
			rewards: peakTask ? { peak_rate: 1 } : {},
			description: { ...description(), verifier: `bench-${task}`, restoration: { method: "world-template", world_settings: [] }, spec_digest: conditionsDigest(played) },
		});
	});

	expect(new Set(records.map((record) => record.task.cap_s)).size).toBeGreaterThan(1);
	const { conditions } = benchReport(records);
	expect(conditions.map((condition) => [condition.headline, Object.keys(condition.tasks).length])).toEqual([["complete", BENCH_TASKS.length]]);
});

const withoutT13 = (startedAt: string) => BENCH_TASKS.filter((task) => task !== "T13").map((task) => (PEAK_TASKS.includes(task) ? peak(task, 1) : bench(task, 10, { startedAt })));

test("a condition is judged on the bench of its first attempt", () => {
	const [before] = benchReport(withoutT13(BEFORE_T13)).conditions;
	expect([before?.headline, before?.bench, before?.missing_tasks]).toEqual(["complete", "12 tasks (before T13)", []]);
	const [after] = benchReport(withoutT13(AFTER_T13)).conditions;
	expect([after?.headline, after?.bench, after?.missing_tasks, after?.bench_score]).toEqual(["incomplete", "13 tasks", ["T13"], null]);
});

test("a condition's required tasks are the original twelve and any later task joined by its first attempt", () => {
	hegel.test(
		(tc) => {
			const startedAt = new Date(Date.parse("2026-10-01T00:00:00Z") + tc.draw(gs.integers({ minValue: 0, maxValue: 40 * 86_400_000 }))).toISOString();
			const supplied = BENCH_TASKS.filter((task) => task === "T1" || tc.draw(gs.booleans()));
			const [condition] = benchReport(supplied.map((task) => bench(task, 10, { startedAt }))).conditions;
			const t13Joined = Date.parse(startedAt) >= Date.parse("2026-10-28T00:00:00Z");
			const required = BENCH_TASKS.filter((task) => task !== "T13" || t13Joined);
			expect(condition?.missing_tasks.toSorted()).toEqual(required.filter((task) => !supplied.includes(task)).toSorted());
			expect(condition?.bench).toBe(t13Joined ? "13 tasks" : "12 tasks (before T13)");
		},
		{ testCases: 50 },
	);
});

test("an unknown agent version or description never makes a headline", () => {
	for (const changes of [{ version: null }, { description: { ...description({ paper: null }), verifier: "bench-T1", restoration: { method: "world-template" as const, world_settings: [] } } }]) {
		const records = everyTask(10).map((record, index) => (index === 0 ? bench("T1", 10, changes) : record));
		const unknown = benchReport(records).conditions.find((condition) => condition.agent.startsWith("unknown ") || condition.trial.startsWith("unknown "));
		expect([unknown?.headline, unknown?.bench_score]).toEqual(["incomplete", null]);
	}
});

test("code metrics show as each condition's means over its valid runs", () => {
	const code = (executions: number, lines: number | null) => ({
		executions,
		distinct_programs: 1,
		reruns: 0,
		revisions: {},
		lines_left: lines,
		game_requests: 0,
		long_run_share: null,
		program_s: 1,
		turn_s: 2,
		idle_s: 3,
		plumbing_errors: {},
		ai_calls: {},
		first_input_s: null,
		first_revision_s: null,
		papercuts: { play: 0, post_run: 0 },
		main_turn_s: 1,
		time_share: { main_turn: 0.5 },
		model_latency: { main_turn: { count: executions, p50: lines ?? 0, p90: 9, p99: 9 } },
	});

	const [condition] = benchReport([bench("T1", 10, { code: code(2, null) }), bench("T1", 20, { code: code(5, 10) }), bench("T1", 30, { code: code(100, 100), status: "rate-limited" })]).conditions;
	expect([condition?.code?.["executions"], condition?.code?.["lines_left"]]).toEqual([3.5, 10]);
	expect([
		condition?.code?.["main_turns"],
		condition?.code?.["main_turn_p50_ms"],
		condition?.code?.["main_turn_s"],
		condition?.code?.["ai_call_s"],
		condition?.code?.["main_turn_share"],
		condition?.code?.["bash_share"],
	]).toEqual([3.5, 5, 1, undefined, 0.5, undefined]);
	expect(benchReport([bench("T1", 10)]).conditions[0]?.code).toBeUndefined();
});

test("the report keeps apart what was not played alike, whatever the order of the runs", () => {
	hegel.test(
		(tc) => {
			const records = [
				bench("T1", null, { capS: 20 }),
				bench("T1", 100),
				bench("T1", 50, { version: "other-agent" }),
				bench("T1", 50, { description: { ...description({ set: "lamo_b" }), verifier: "bench-T1", restoration: { method: "world-template", world_settings: [] } } }),
				bench("T3", null),
			];

			const shuffled = records
				.map((record) => [tc.draw(gs.integers({ minValue: 0, maxValue: 1000 })), record] as const)
				.toSorted(([left], [right]) => left - right)
				.map(([, record]) => record);

			const report = benchReport(shuffled);
			expect(report).toEqual(benchReport(records));
			expect(report.conditions).toHaveLength(3);
			const main = report.conditions.find((condition) => condition.agent === "aaaaaaaaaaaa" && "T3" in condition.tasks);
			const capped = Object.entries(main?.tasks ?? {}).flatMap(([name, task]) => (name.startsWith("T1@") ? [[task.rmst_s, task.time_score]] : []));
			expect(capped.toSorted((left, right) => (left[0] ?? 0) - (right[0] ?? 0))).toEqual([
				[20, 0],
				[100, 0.667],
			]);
		},
		{ testCases: 50 },
	);
});
