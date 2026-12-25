import { expect, test } from "bun:test";
import { advancement, answer, goalAndBonus, peakRate } from "../src/bench-scoring.ts";
import { HELPER, QUESTION } from "../src/bench-tasks.ts";
import { milestones, stat, step } from "../src/milestone-scoring.ts";
import type { ScoreFields } from "../src/scoring.ts";
import { teamEnd, teamFields, teamVerifier } from "../src/team-score.ts";

const RUN = { id: "20261212-120000-team", end: "time", runS: 600, deaths: 0 };

test("the team is done when any player is, at the earliest, with each milestone at its first player, the counted rewards summed and the farthest any player got", () => {
	const spec = goalAndBonus("minecraft:iron_sword", { item: "minecraft:iron_ingot", field: "iron_ingots_held" }, []);

	const fields = teamFields(spec, {
		a: { done: false, time_to_done_s: null, milestones: { log: 30, iron: 400 }, rewards: { iron_ingots_held: 2 }, bench: { iron_ingots_held: 2, max_distance_from_start: 40 } },
		b: { done: true, time_to_done_s: 500, milestones: { log: 12 }, rewards: { iron_ingots_held: 3 }, bench: { iron_ingots_held: 3, max_distance_from_start: 12 } },
		c: { done: true, time_to_done_s: 700, milestones: {}, rewards: { iron_ingots_held: 0 }, bench: { iron_ingots_held: 0, max_distance_from_start: 5 } },
	});

	expect(fields).toEqual({
		done: true,
		time_to_done_s: 500,
		milestones: { log: 12, iron: 400 },
		rewards: { iron_ingots_held: 5, done: 1 },
		bench: { iron_ingots_held: 5, max_distance_from_start: 40 },
	});
});

test("a team's answer is the task's one answer, asked when the question first came, and what each player said stays its own", () => {
	const spec = answer(HELPER, QUESTION, 4);
	const a: ScoreFields = { done: true, time_to_done_s: 25, bench: { asked_s: 21, said: "4 cows", answer: 4, max_distance_from_start: 3 } };
	const b: ScoreFields = { done: false, time_to_done_s: null, bench: { asked_s: 20, said: "five", answer: 4, max_distance_from_start: 6 } };
	const team = teamFields(spec, { a, b });
	const verifier = teamVerifier(team, a, RUN);

	expect(team.bench).toEqual({ asked_s: 20, answer: 4, max_distance_from_start: 6 });
	expect(verifier.bench).toMatchObject({ answer: 4, asked_s: 20, said: "4 cows", player: { done: true, time_to_done_s: 25 } });
	expect(teamVerifier(team, b, RUN).bench?.["said"]).toBe("five");
	expect(verifier.rewards).toEqual({ done: 1 });
});

test("the milestones the players reached count once toward the team's share of the steps, over the task's steps", () => {
	const spec = milestones([step("pen", stat(["minecraft.walk_one_cm"], 1)), step("answered", stat(["minecraft.jump"], 1)), step("right", stat(["minecraft.jump"], 2))]);

	const team = teamFields(spec, {
		a: { done: false, time_to_done_s: null, milestones: { pen: 10, answered: 20 }, rewards: { milestone_fraction: 0.667 }, bench: { milestones_reached: 2, milestones_total: 3 } },
		b: { done: false, time_to_done_s: null, milestones: { pen: 5, right: 30 }, rewards: { milestone_fraction: 0.667 }, bench: { milestones_reached: 2, milestones_total: 3 } },
	});

	expect(team.milestones).toEqual({ pen: 5, answered: 20, right: 30 });
	expect(team.rewards).toEqual({ milestone_fraction: 1, done: 0 });
	expect(team.bench).toMatchObject({ milestones_reached: 3, milestones_total: 3 });
});

test("a team that falls short of an advancement has the share of its steps the players reached between them", () => {
	const steps = ["stone_age", "iron", "nether"].map((name) => ({ name, advancement: `minecraft:story/${name}` }));
	const short = (reached: Record<string, number>): ScoreFields => ({ done: false, time_to_done_s: null, milestones: reached, rewards: { milestone_fraction: 0.333 }, bench: {} });

	expect(teamFields(advancement("minecraft:story/nether", steps), { a: short({ stone_age: 10 }), b: short({ iron: 90 }) }).rewards).toEqual({ milestone_fraction: 0.667, done: 0 });
	expect(teamFields(advancement("minecraft:story/nether"), { a: { done: false, time_to_done_s: null, bench: {} } }).rewards).toEqual({ done: 0 });
});

test("a team's peak rate is the best window of the players' counts summed at the polls each of them has, not the sum of each one's peak", () => {
	const spec = peakRate(["minecraft.mined:minecraft.oak_log"]);

	const early = [
		[0, 0],
		[150, 30],
		[300, 60],
		[450, 60],
		[600, 60],
	];

	const late = [
		[0, 0],
		[150, 0],
		[300, 0],
		[600, 60],
	];

	const fields = (samples: ReadonlyArray<ReadonlyArray<number>>, rate: number): ScoreFields => ({
		done: false,
		time_to_done_s: null,
		rewards: { peak_rate: rate },
		bench: { total: 60, peak_rate_per_min: rate, samples },
	});

	const team = teamFields(spec, { a: fields(early, 12), b: fields(late, 12) });

	expect(team.rewards).toEqual({ peak_rate: 12, done: 0 });
	expect(team.bench).toMatchObject({
		total: 120,
		peak_rate_per_min: 12,
		samples: [
			[0, 0],
			[150, 30],
			[300, 60],
			[600, 120],
		],
	});
	expect(teamVerifier(team, undefined, RUN).rewards).toEqual({ done: 0, peak_rate: 12 });
});

test("a player who meets the objective ends the team's run; a player's own death does not", () => {
	expect(teamEnd([undefined, "done"])).toBe("done");
	expect(teamEnd(["died", undefined])).toBeUndefined();
});
