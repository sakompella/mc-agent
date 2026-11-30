import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Effect } from "effect";
import { POLL_S, reach, reachTask, STALL_S, verifierOf } from "../src/reach.ts";
import type { Position } from "../src/replies.ts";
import { groundY, target } from "../src/scene.ts";
import { drawScene } from "../src/scene-draw.ts";
import { feed, still } from "./scoring-fixtures.ts";

const SCENE = Effect.runSync(drawScene("cliff_ledge", 0));

const GROUND = groundY(SCENE);

const [GOLD_X, GOLD_Z] = target(SCENE);

const START: Position = [SCENE.start.x, GROUND, SCENE.start.z];

const towardGold = (blocks: number, y = GROUND): Position => {
	const length = Math.hypot(GOLD_X - START[0], GOLD_Z - START[2]);

	return [START[0] + ((GOLD_X - START[0]) * blocks) / length, y, START[2] + ((GOLD_Z - START[2]) * blocks) / length];
};

test("the verifier names its stall bound, as Python's does", () => {
	expect(verifierOf(reachTask())).toBe("reach-c81c38a9b329");
	expect(verifierOf(reachTask(20))).not.toBe(verifierOf(reachTask()));
});

test("a player who stays by the gold for a second is done at the first sample there", () => {
	const by: Position = [GOLD_X + 1.5, GROUND, GOLD_Z];
	const { end, score } = feed(reach(SCENE, reachTask()), [[0, START], ...still(2, POLL_S, by).map(([at, position]) => [at + 10.2, position] as const)]);

	expect(end).toBe("done");
	expect(score.fields.time_to_done_s).toBe(10.2);
	expect(score.fields.reach).toMatchObject({ min_distance: 1.5, final_distance: 1.5, last_progress_s: 10.2, falls: 0, stall_s: STALL_S });
});

test("standing still stalls at the bound, and standing near the gold below the ground is not arriving", () => {
	expect(feed(reach(SCENE, reachTask(10)), still(20, POLL_S, START)).end).toBe("stalled");
	expect(feed(reach(SCENE, reachTask()), still(5, POLL_S, [GOLD_X, GROUND - 2, GOLD_Z])).end).toBeUndefined();
});

test("one fall is one however often the player jumps in the pit, until back on the ground", () => {
	const pit: Position = [GOLD_X, GROUND - 2, GOLD_Z];
	const polls = [START, pit, [GOLD_X, GROUND - 0.8, GOLD_Z] as const, pit, START, pit].map((position, n) => [n * POLL_S, position] as const);

	expect(feed(reach(SCENE, reachTask()), polls).score.fields.reach?.falls).toBe(2);
});

test("arriving at the sample where the stall bound runs out is done, not stalled", () => {
	const atGold: Position = [GOLD_X, GROUND, GOLD_Z];

	expect(feed(reach(SCENE, reachTask(1)), still(1, POLL_S, atGold)).end).toBe("done");
});

const position = gs.oneOf(
	gs.just(START),
	gs
		.tuples(gs.floats({ minValue: -3, maxValue: 3 }), gs.sampledFrom([GROUND, GROUND + 1, GROUND - 2]), gs.floats({ minValue: -3, maxValue: 3 }))
		.map(([dx, y, dz]): Position => [GOLD_X + dx, y, GOLD_Z + dz]),
	gs.tuples(gs.floats({ minValue: 0, maxValue: 12 }), gs.sampledFrom([GROUND, GROUND - 1, GROUND - 2])).map(([blocks, y]) => towardGold(blocks, y)),
);

test("over random walks a stall comes exactly when no sample got nearer for the bound, and done only after a held arrival", () => {
	hegel.test((tc) => {
		const stallS = tc.draw(gs.sampledFrom([1.0, 3.0, 10.0]));
		const positions = tc.draw(gs.arrays(position, { minSize: 1, maxSize: 300 }));
		const polls = positions.map((each, n) => [Math.round(n * 2) / 10, each] as const);
		const { score, end, played } = feed(reach(SCENE, reachTask(stallS)), polls);
		const samples = polls.slice(0, played);
		const toTop = ([x, y, z]: Position) => Math.hypot(x - GOLD_X, y - GROUND, z - GOLD_Z);
		const nearest = samples.map((_, n) => Math.min(...samples.slice(0, n + 1).map(([, each]) => toTop(each))));
		const recordAt = nearest.map((least, n) => samples.find(([, each], m) => m <= n && toTop(each) === least)?.[0] ?? 0);
		const gaps = samples.map(([at], n) => at - (recordAt[n] ?? 0));
		const reached = score.fields.reach;

		expect(reached?.min_distance ?? 0).toBeLessThanOrEqual(Math.min(reached?.start_distance ?? 0, reached?.final_distance ?? 0));
		expect(end === "stalled").toBe(end !== "done" && (gaps.at(-1) ?? 0) >= stallS);
		expect(gaps.slice(0, -1).every((gap) => gap < stallS)).toBe(true);
		expect(score.fields.done).toBe(end === "done");

		if (end === "done") {
			const from = score.fields.time_to_done_s ?? 0;
			const held = samples.filter(([at]) => from <= at && at <= from + 1.0);

			expect(held.every(([, [x, y, z]]) => Math.hypot(x - GOLD_X, z - GOLD_Z) <= 2.5 && y >= GROUND - 0.5)).toBe(true);
			expect(held.length).toBeGreaterThan(1.0 / POLL_S);
		}
	});
});
