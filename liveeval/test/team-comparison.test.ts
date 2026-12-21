import { expect, test } from "bun:test";
import { Schema } from "effect";
import { benchReport } from "../src/bench-report.ts";
import { history } from "../src/history.ts";
import { RunRecord } from "../src/run-record.ts";
import { runRecord } from "./fixtures.ts";

const attempt = (team: boolean) =>
	Schema.decodeUnknownSync(RunRecord)(
		runRecord({
			runId: team ? "coop-lamo" : "solo",
			task: "T1",
			family: "bench",
			doneS: team ? 40 : null,
			sections: { task: { id: "bench/T1" }, verifier: { bench: team ? { team_run: "coop", player: { done: false } } : {} } },
		}),
	);

test("a team win from before team digests never counts toward the solo agent's success rate", () => {
	const attempts = [attempt(false), attempt(true)];
	const report = benchReport(attempts);
	expect(report.conditions).toHaveLength(2);
	expect(report.conditions.map((row) => row.tasks["T1"]?.success_rate).toSorted()).toEqual([0, 1]);
});

test("history keeps team records without team settings apart from a solo attempt", () => {
	const rows = history("bench/T1", [attempt(false), attempt(true)])
		.trim()
		.split("\n");

	expect(rows).toHaveLength(3);
});
