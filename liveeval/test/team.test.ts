import { expect, test } from "bun:test";
import { Result } from "effect";
import { type RunSpec, specOf, teamPlayerSpec } from "../src/run-spec.ts";
import { playerObjective, teamEnd, teamFields } from "../src/team.ts";

const FILE = "/specs/team.json";

const team = (overrides: Partial<typeof RunSpec.Encoded> = {}) =>
	specOf(
		{
			label: "swarm",
			set: "lamo_f",
			play: { kind: "bench", task: "T13", seed: 1, template: "t13-w1" },
			agent: { ai_config: { aliases: { main: { route: "anthropic", model: "claude-sonnet-5-5", effort: "medium" } }, spendUsd: 5 }, bash_wait_ms: 30_000 },
			team: {
				players: [
					{ set: "lamo_f", role: "lead" },
					{ set: "swarm_a", role: "miner", agent: { bash_wait_ms: 5000 } },
				],
			},
			...overrides,
		},
		FILE,
	);

test("a team player's spec is the run's on its own set, with its agent settings over the run's and no team", () => {
	const spec = Result.getOrThrow(team());
	const [, miner] = spec.team?.players ?? [];

	if (miner === undefined) throw new Error("no second player");
	const own = Result.getOrThrow(teamPlayerSpec(spec, miner, FILE));

	expect(own.set).toBe("swarm_a");
	expect(own.team).toBeUndefined();
	expect(own.agent.bash_wait_ms).toBe(5000);
	expect(own.agent.ai_config).toEqual(spec.agent.ai_config);
});

test("a team player's AI config replaces the run's", () => {
	const spec = Result.getOrThrow(team());
	const kimi = { aliases: { main: { route: "cerebras", model: "moonshotai-kimi-k3.1-pro-trial", effort: "high" } }, spendUsd: 5 };
	const own = Result.getOrThrow(teamPlayerSpec(spec, { set: "swarm_b", role: "scout", agent: { ai_config: kimi } }, FILE));

	expect(own.agent.ai_config.aliases["main"]?.route).toBe("cerebras");
});

test("a team plays one template world, without a human or a kill", () => {
	expect(Result.isFailure(team({ play: { kind: "early_game", task: "table", seed: 1 } }))).toBe(true);
	expect(Result.isFailure(team({ kill_at_s: 60 }))).toBe(true);
	expect(Result.isSuccess(team({ play: { kind: "free", objective: "Build a house.", template: "t13-w1" }, agent: { spend_cap_usd: 3 } }))).toBe(true);
});

test("the team is done when any player is, at the earliest, with each milestone at its first player and the rewards summed", () => {
	const fields = teamFields({
		a: { done: false, time_to_done_s: null, milestones: { log: 30, iron: 400 }, rewards: { iron_ingots_held: 2 }, bench: { iron_ingots_held: 2, max_distance_from_start: 40 } },
		b: { done: true, time_to_done_s: 500, milestones: { log: 12 }, rewards: { iron_ingots_held: 3 }, bench: { iron_ingots_held: 3 } },
		c: { done: true, time_to_done_s: 700, milestones: {}, rewards: {} },
	});

	expect(fields).toEqual({
		done: true,
		time_to_done_s: 500,
		milestones: { log: 12, iron: 400 },
		rewards: { iron_ingots_held: 5, done: 1 },
		bench: { iron_ingots_held: 5, max_distance_from_start: 40 },
	});
});

test("a player who meets the objective ends the team's run; a player's own death does not", () => {
	expect(teamEnd([undefined, "done"])).toBe("done");
	expect(teamEnd(["died", undefined])).toBeUndefined();
});

test("each player is told its own role and the others, not itself", () => {
	const roster = [
		{ name: "lamo_f", role: "lead" },
		{ name: "swarm_a", role: "miner", personality: "careful" },
	];

	const told = playerObjective("Make an iron sword.", roster, "swarm_a");

	expect(told).toContain("Make an iron sword.");
	expect(told).toContain("miner");
	expect(told).toContain("careful");
	expect(told).toContain("lamo_f (lead)");
	expect(told).not.toContain("swarm_a (miner)");
});
