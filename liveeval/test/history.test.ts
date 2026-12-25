import { expect, test } from "bun:test";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, Result } from "effect";
import { history, tasks } from "../src/history.ts";
import { comparison, digest } from "../src/run-record.ts";
import { recordsIn, RecordUnreadable } from "../src/run-records.ts";
import { conditionsDigest, encodeSpec, type LoadedSpec, specOf } from "../src/run-spec.ts";
import { type Attempt, description, runRecord, temporary, writeRun, writeRuns } from "./fixtures.ts";

const cells = (text: string): string[][] =>
	text.split("\n").map((row) =>
		row
			.split("  ")
			.map((cell) => cell.trim())
			.filter((cell) => cell !== ""),
	);

const read = (runs: string) => Effect.runPromise(recordsIn(runs).pipe(Effect.provide(BunServices.layer)));

const withRuns = async (attempts: ReadonlyArray<Attempt>, check: (runs: string) => Promise<void>) => {
	const [root, remove] = temporary();

	try {
		writeRuns(join(root, "runs"), attempts);
		await check(join(root, "runs"));
	} finally {
		remove();
	}
};

test("runs of a task are grouped by task and agent version in the order they first ran, and rated on valid runs", () =>
	withRuns(
		[
			{ runId: "b1", version: "bbbbbbbbbbbb", startedAt: "2026-10-25T09:00:00.000Z", doneS: 200 },
			{ runId: "a1", version: "aaaaaaaaaaaa", startedAt: "2026-10-24T09:00:00.000Z", doneS: 280 },
			{ runId: "a2", version: "aaaaaaaaaaaa", startedAt: "2026-10-24T10:00:00.000Z" },
			{ runId: "a3", version: "aaaaaaaaaaaa", startedAt: "2026-10-24T11:00:00.000Z", status: "rate-limited" },
			{ runId: "a4", version: "aaaaaaaaaaaa", startedAt: "2026-10-24T12:00:00.000Z", failure: { type: "RunFailed", message: "no manifest" } },
			{ runId: "b2", version: "bbbbbbbbbbbb", startedAt: "2026-10-25T10:00:00.000Z", doneS: 150 },
			{ runId: "b3", version: "bbbbbbbbbbbb", startedAt: "2026-10-25T11:00:00.000Z", doneS: 400, capS: 1800 },
			{ runId: "t1", version: "bbbbbbbbbbbb", startedAt: "2026-10-25T12:00:00.000Z", doneS: 90, task: "table" },
		],
		async (runs) => {
			const records = await read(runs);
			const rows = cells(history("early_game-3/pickaxe", records));
			expect(rows[0]?.slice(0, 12)).toEqual(["task", "cap_s", "agent", "trial", "settings", "attempts", "failed", "valid", "completed", "rate", "median_completed_s", "best_s"]);
			expect(rows.slice(1).map((row) => [...row.slice(1, 3), ...row.slice(5, 12)])).toEqual([
				["300", "aaaaaaaaaaaa", "4", "1", "2", "1", "50%", "280", "280"],
				["300", "bbbbbbbbbbbb", "2", "0", "2", "2", "100%", "175", "150"],
				["1800", "bbbbbbbbbbbb", "1", "0", "1", "1", "100%", "400", "400"],
			]);
			expect(new Set(rows.slice(1).map((row) => row[3]))).toEqual(new Set([String(comparison(description()))]));
			expect(rows[1]?.[4]).toBe("854x480 main=anthropic/claude-opus-5-5");
			expect(cells(tasks(records))).toEqual([
				["early_game-3/pickaxe", "7"],
				["early_game-3/table", "1"],
			]);
			expect(history("early_game-9/table", records)).toBe("no run records of early_game-9/table");
		},
	));

test("a run recorded when the spec digest still hashed host paths is in one row with a later run of the same spec in another checkout (#336)", async () => {
	const [root, remove] = temporary();

	const attempt = (runId: string, home: string, digestOf: (spec: LoadedSpec) => string) => {
		const spec = Result.getOrThrow(
			specOf({ play: { kind: "early_game", task: "pickaxe", seed: 3 }, seconds: 300, agent: { library: { repo: "library", ref: "80b6cdaa" }, wiki: "wiki" } }, `${home}/spec.json`),
		);

		writeRun(join(root, "runs"), runId, { ...runRecord({ runId, description: { ...description(), spec_digest: digestOf(spec) } }), spec: encodeSpec(spec) });
	};

	/** The digest of a spec's conditions as it was made before, its paths among them. */
	const withPaths = (spec: LoadedSpec): string => {
		const { label: _label, play: _play, seconds: _seconds, retry_rate_limited: _retries, server: _server, ...conditions } = encodeSpec(spec);

		return digest(conditions);
	};

	try {
		attempt("before", "/home/one", withPaths);
		attempt("after", "/srv/two", conditionsDigest);
		expect(
			cells(history("early_game-3/pickaxe", await read(join(root, "runs"))))
				.slice(1)
				.map((row) => row[5]),
		).toEqual(["2"]);
	} finally {
		remove();
	}
});

test("a run whose description is missing or partly unknown, or whose agent version is unknown, is a row of its own", () =>
	withRuns(
		[
			{ runId: "old", startedAt: "2026-10-24T08:00:00.000Z", doneS: 100, description: null },
			{ runId: "x", startedAt: "2026-10-24T09:00:00.000Z", doneS: 100, description: description({ paper: null }) },
			{ runId: "y", startedAt: "2026-10-24T10:00:00.000Z", doneS: 100, description: description({ paper: null }) },
			{ runId: "z", startedAt: "2026-10-24T11:00:00.000Z", doneS: 100 },
			{ runId: "u1", startedAt: "2026-10-24T12:00:00.000Z", doneS: 100, version: null },
			{ runId: "u2", startedAt: "2026-10-24T13:00:00.000Z", doneS: 100, version: null },
		],
		async (runs) => {
			const rows = cells(history("early_game-3/pickaxe", await read(runs))).slice(1);
			expect(rows.map((row) => [row[2], row[3], row[5]])).toEqual([
				["aaaaaaaaaaaa", "none", "1"],
				["aaaaaaaaaaaa", "unknown: paper", "1"],
				["aaaaaaaaaaaa", "unknown: paper", "1"],
				["aaaaaaaaaaaa", String(comparison(description())), "1"],
				["unknown", String(comparison(description())), "1"],
				["unknown", String(comparison(description())), "1"],
			]);
		},
	));

test("descriptions that differ split runs, and reordered maps do not", () => {
	const agent = (pause: number, models: Readonly<Record<string, string>>) => description({ agent: { pause: { maxPauseMs: pause }, models } });

	return withRuns(
		[
			{ runId: "a", startedAt: "2026-10-24T09:00:00.000Z", description: agent(900000, { main: "r/m", decider: "r/d" }) },
			{ runId: "b", startedAt: "2026-10-24T10:00:00.000Z", description: agent(900000, { decider: "r/d", main: "r/m" }) },
			{ runId: "c", startedAt: "2026-10-24T11:00:00.000Z", description: agent(0, { main: "r/m", decider: "r/d" }) },
			{ runId: "d", startedAt: "2026-10-24T12:00:00.000Z", description: { ...agent(900000, { main: "r/m" }), set: "lamo_b" } },
		],
		async (runs) =>
			expect(
				cells(history("early_game-3/pickaxe", await read(runs)))
					.slice(1)
					.map((row) => row[5]),
			).toEqual(["2", "1", "1"]),
	);
});

test("a logs directory without runs has no run records", async () => {
	const [root, remove] = temporary();

	try {
		expect(tasks(await read(join(root, "runs")))).toBe("no run records");
	} finally {
		remove();
	}
});

test("a record of a schema version this reader does not know is unreadable", async () => {
	const [root, remove] = temporary();

	try {
		writeRun(join(root, "runs"), "x", { ...runRecord({ runId: "x" }), schema_version: 2 });
		const error = await Effect.runPromise(recordsIn(join(root, "runs")).pipe(Effect.flip, Effect.provide(BunServices.layer)));
		expect(error).toBeInstanceOf(RecordUnreadable);
		expect(error.message).toEndWith("schema_version 2, this reader knows 1");
	} finally {
		remove();
	}
});
