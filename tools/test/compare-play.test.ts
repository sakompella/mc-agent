import { expect, test } from "bun:test";
import { score, scoringOf } from "@lamo/liveeval/bench-scoring";
import { Effect } from "effect";
import { type Poll, replay, replayDeltas, type World } from "../src/compare/play.ts";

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
