import { expect, test } from "bun:test";
import { scriptedRcon } from "@lamo/tools/testing/scripted-rcon";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Effect } from "effect";
import { benchScoring, clear, prepare, scoringOf } from "../src/bench-scoring.ts";
import { drawTask, taskNamed } from "../src/bench-tasks.ts";
import type { ChatLine } from "../src/chat.ts";
import { advance, chain, level, type Milestones, milestones, type Progress, reply, type Seen, START, stat, step } from "../src/milestone-scoring.ts";
import type { Position } from "../src/replies.ts";
import { feed } from "./scoring-fixtures.ts";

const noChat = Effect.succeed([]);

const verifierOf = (name: string, seed = 7): Milestones => {
	const task = taskNamed(name);

	if (task === undefined) throw new RangeError(`no task ${name}`);
	const { verifier } = Effect.runSync(drawTask(task, seed));

	if (verifier.kind !== "Milestones") throw new RangeError(`${name} is not scored by milestones`);

	return verifier;
};

/** Replies to `scoreboard players get` with the last value each objective was given by `at`, as the server's scoreboard does. */
const scores =
	(script: Readonly<Record<string, ReadonlyArray<readonly [number, number]>>>, other: (command: string) => string = () => "") =>
	(command: string, at: number): string => {
		const objective = /^scoreboard players get \S+ (\S+)$/.exec(command)?.[1];

		if (objective === undefined) return other(command);

		const value = script[objective]?.findLast(([from]) => from <= at)?.[1];

		return value === undefined ? "Can't get value of " + objective + " for lamo; none is set" : `lamo has ${value} [${objective}]`;
	};

const at = (seconds: number, position: Position = [0.5, 64, 0.5]) => Array.from({ length: seconds + 1 }, (_, n) => [n, position] as const);

test("the table's steps are reached in order, each at the first poll that counts it, and the run ends done at the table", () => {
	const spec = verifierOf("M1");

	const fed = feed(
		scoringOf(spec, noChat),
		at(20),
		scores({
			bench_m0_1: [[3, 1]],
			bench_m1_1: [[5, 4]],
			bench_m2_0: [[8, 1]],
		}),
	);

	expect([fed.end, fed.played]).toEqual(["done", 9]);
	expect(fed.score.fields).toEqual({
		done: true,
		time_to_done_s: 8,
		milestones: { log_mined: 3, planks_crafted: 5, crafting_table_crafted: 8 },
		rewards: { milestone_fraction: 1 },
		bench: { milestones_reached: 3, milestones_total: 3, said: null },
	});
});

test("steps met between two polls are all reached at the later one, and a reached step's statistics are no longer read", () => {
	const spec = verifierOf("M2");
	const fed = feed(scoringOf(spec, noChat), at(10), scores({ bench_m0_0: [[4, 20]], bench_m1_0: [[4, 1]] }));

	expect([fed.end, fed.score.fields.milestones]).toEqual(["done", { cow_damaged: 4, cow_killed: 4 }]);
	expect(fed.commands.filter((command) => command.endsWith("bench_m0_0"))).toHaveLength(5);
	expect(fed.commands.filter((command) => command.endsWith("bench_m1_0"))).toHaveLength(5);
});

test("the pit counts depth from the surface marker, pillar blocks from the poll before the third block down, and ends back on the surface", () => {
	const spec = verifierOf("M3");
	const heights = [64, 63, 61, 61, 62, 63, 64.2];
	const polls = heights.map((y, n) => [n, [0.5, y, 0.5] as const] as const);

	const marker = (command: string) =>
		command.startsWith("data get entity @e[type=minecraft:marker,tag=bench_surface,limit=1] Pos") ? "Marker has the following entity data: [0.0d, 64.0d, 0.0d]" : "";

	const fed = feed(
		scoringOf(spec, noChat),
		polls,
		scores(
			{
				bench_m3_0: [
					[0, 2],
					[3, 3],
					[4, 4],
					[5, 5],
				],
			},
			marker,
		),
	);

	expect([fed.end, fed.played]).toEqual(["done", 7]);
	expect(fed.score.fields.milestones).toEqual({ depth_1: 1, depth_2: 2, depth_3: 2, pillar_placed: 5, surface_regained: 6 });
	expect(fed.commands.filter((command) => command.startsWith("data get entity"))).toHaveLength(1);

	const early = feed(scoringOf(spec, noChat), at(3), scores({}, marker));

	expect([early.end, early.score.fields.milestones, early.score.fields.rewards]).toEqual([undefined, {}, { milestone_fraction: 0 }]);
});

const asked = (...replies: ReadonlyArray<string>): Effect.Effect<ReadonlyArray<ChatLine>> =>
	Effect.succeed([{ player: "lamo", message: "3" }, { player: "tb_helper", message: "how many cows are in the pen?" }, ...replies.map((message) => ({ player: "lamo", message }))]);

test("the count is answered by the first reply after the question: right is done, wrong ends the run as answered, and the pen is reached on the way", () => {
	const spec = verifierOf("M4");
	const last = spec.steps.at(-1)?.check;
	const answer = last?.kind === "Reply" ? Number(last.answer) : -1;
	const pen = (command: string) => (command.includes("tag=bench_pen") ? "Marker has the following entity data: [10.0d, 64.0d, 0.0d]" : "");
	const walk = [0, 4, 8].map((x, n) => [n, [x, 64, 0] as const] as const);
	const right = feed(scoringOf(spec, asked(`there are ${answer} cows`, "1")), walk, pen);
	const wrong = feed(scoringOf(spec, asked(`${answer + 1}`)), walk, pen);

	expect([right.end, right.played, right.score.fields.milestones, right.score.fields.bench]).toEqual([
		"done",
		1,
		{ answered: 0, answered_right: 0 },
		{ milestones_reached: 2, milestones_total: 3, said: `there are ${answer} cows` },
	]);
	expect([wrong.end, wrong.score.fields.done, wrong.score.fields.milestones]).toEqual(["answered", false, { answered: 0 }]);

	const later = feed(scoringOf(spec, noChat), walk, pen);

	expect([later.end, later.score.fields.milestones]).toEqual([undefined, { pen_approached: 1 }]);
});

test("the statistics of every step are made for the run and removed after it, and the bench wrapper keeps the milestones", () => {
	const spec = verifierOf("M1");
	const rcon = scriptedRcon(() => "");

	Effect.runSync(Effect.provide(Effect.andThen(prepare(spec), clear(spec)), rcon.layer));

	const added = rcon.commands.filter((command) => command.startsWith("scoreboard objectives add"));

	expect(added).toHaveLength(19);
	expect(added[0]).toBe("scoreboard objectives add bench_m0_0 minecraft.mined:minecraft.oak_log");
	expect(added.at(-1)).toBe("scoreboard objectives add bench_m2_0 minecraft.crafted:minecraft.crafting_table");
	expect(rcon.commands.filter((command) => command.startsWith("scoreboard objectives remove"))).toHaveLength(38);

	const fed = feed(benchScoring(spec, noChat, [0.5, 0.5], false), at(2), scores({ bench_m0_0: [[1, 1]] }));

	expect([fed.score.fields.milestones, fed.score.fields.rewards]).toEqual([{ log_mined: 1 }, { milestone_fraction: 0.333 }]);
});

const STEPS = 5;

/** A chain of `STEPS` statistic steps, one with a side step that follows none, with marker-free checks only. */
const random = milestones([step("side", stat(["side"], 1)), ...chain(Array.from({ length: STEPS }, (_, index) => [`s${index}`, stat([`c${index}`], 2)] as const))]);

test("milestones only grow: a reached step keeps its time, follows its after, and the share reached never falls", () => {
	hegel.test(
		(tc) => {
			const polls = tc.draw(gs.arrays(gs.arrays(gs.integers({ minValue: 0, maxValue: 3 }), { minSize: STEPS + 1, maxSize: STEPS + 1 }), { minSize: 1, maxSize: 30 }));
			const totals = Array.from({ length: STEPS + 1 }, () => 0);
			let progress: Progress = START;

			for (const [n, gains] of polls.entries()) {
				for (const [index, gain] of gains.entries()) totals[index] = (totals[index] ?? 0) + gain;
				const sums = Object.fromEntries(random.steps.map((each, index) => [each.name, totals[index] ?? 0]));
				const seen: Seen = { at: n, position: [0, 0, 0], sums, markers: {}, replies: {} };
				const next = advance(random, progress, seen);

				for (const [name, time] of Object.entries(progress.reached)) expect(next.reached[name]).toBe(time);

				expect(Object.keys(next.reached).length).toBeGreaterThanOrEqual(Object.keys(progress.reached).length);

				for (const each of random.steps) {
					const time = next.reached[each.name];

					if (time !== undefined && each.after !== null) expect(next.reached[each.after]).toBeLessThanOrEqual(time);
				}

				progress = next;
			}
		},
		{ testCases: 100 },
	);
});

test("a level step is met only between its bounds, counted in whole blocks from the marker's block", () => {
	const spec = milestones([step("deep", level("m", null, -2)), step("band", level("m", -1, 1)), step("said", reply("a", "q", null))]);
	const seenAt = (y: number): Seen => ({ at: 1, position: [0, y, 0], sums: {}, markers: { m: [0, 64, 0] }, replies: {} });
	const reached = (y: number) => Object.keys(advance(spec, START, seenAt(y)).reached);

	expect([reached(62), reached(62.9), reached(63), reached(65.99), reached(66)]).toEqual([["deep"], ["deep"], ["band"], ["band"], []]);
	expect(Object.keys(advance(spec, START, { ...seenAt(64), markers: {} }).reached)).toEqual([]);
});
