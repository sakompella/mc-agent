import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { score, scoringOf } from "@lamo/liveeval/bench-scoring";
import { type RunRecord, taskVersion } from "@lamo/liveeval/run-record";
import { Effect } from "effect";
import { writeRuns } from "../../liveeval/test/fixtures.ts";
import { type Poll, playable, recordsUnder, replay, replayDeltas, type World } from "../src/compare/play.ts";

const counted = score("minecraft.custom:minecraft.bell_ring", 3, true);

const polls = (): ReadonlyArray<Poll> => [0, 1, 2].map((at) => ({ at, position: [0, 70, 0], chat: [] }));

const played = (world: World) => Effect.runSync(replay("run", { kind: "bench", task: "T9a" }, (chat) => scoringOf(counted, chat), counted, world, "lamo", polls));

const counting: World = { count: () => 0, advanced: () => false, score: (_, f) => Math.round(f * 3), position: () => undefined };

/** A reply the score reader cannot read, as a TypeScript reader with a broken pattern would find every reply. */
const unreadable: World = { ...counting, score: () => Number.NaN };

test("a replay that fails in TypeScript where Python scores fails the stage, and Python is asked the poll that failed", () => {
	const python = played(counting).result;
	const broken = played(unreadable);

	expect(replayDeltas("run", python, broken.result).map((difference) => difference.path)).toContain("replay#/error");
	expect(broken.job).toMatchObject({ polls: [{ at: 0, replies: { "scoreboard players get lamo bench_score": "lamo has NaN [bench_score]" } }] });
});

test("two replays that fail alike still fail the stage, and two that score alike do not", () => {
	const broken = played(unreadable).result;
	const python = played(counting).result;

	expect(replayDeltas("run", broken, broken)).toEqual([expect.objectContaining({ path: "replay#/error", old: expect.anything(), new: expect.anything() })]);
	expect(replayDeltas("run", python, python)).toEqual([]);
});

test("free play is skipped and counted, bench and scene runs are kept, and only scenes Python drew are compared with Python's", async () => {
	const logs = await mkdtemp(join(tmpdir(), "compare-play-"));

	try {
		writeRuns(join(logs, "runs"), [
			{ runId: "20261026-freeplay-long", family: "freeplay", task: "freeplay" },
			{ runId: "20261026-early", family: "early_game", task: "table" },
			{ runId: "20261026-bench", family: "bench", task: "T9a" },
			{ runId: "20261026-early-ts", family: "early_game", task: "table", sections: { task: { version: taskVersion("bb7e0ff966ff", "Make a stone pickaxe.", 300, 1) } } },
		]);
		const sorted = playable(await Effect.runPromise(recordsUnder(logs).pipe(Effect.provide(BunServices.layer))));
		const ids = (runs: ReadonlyArray<{ readonly record: RunRecord }>) => runs.map(({ record }) => record.trial.run_id);

		expect([ids(sorted.bench), ids(sorted.scenes), ids(sorted.pythonScenes), [...sorted.skipped]]).toEqual([
			["20261026-bench"],
			["20261026-early", "20261026-early-ts"],
			["20261026-early"],
			[["freeplay", 1]],
		]);
	} finally {
		await rm(logs, { recursive: true, force: true });
	}
});
