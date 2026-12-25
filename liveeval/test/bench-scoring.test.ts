import { expect, test } from "bun:test";
import { scriptedRcon } from "@lamo/tools/testing/scripted-rcon";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Effect } from "effect";
import { advancement, answer, benchScoring, clear, goalAndBonus, peakRate, peakRateOf, prepare, score, scoringOf, verifierId } from "../src/bench-scoring.ts";
import { type ChatLine, numbersIn, spokenIn } from "../src/chat.ts";
import { feed, still } from "./scoring-fixtures.ts";

const noChat = Effect.succeed([]);

const scoreAt =
	(counts: ReadonlyArray<readonly [number, number]>) =>
	(command: string, at: number): string =>
		command.startsWith("scoreboard players get") ? `lamo has ${counts.findLast(([from]) => from <= at)?.[1] ?? 0} [bench_score]` : "";

test("a verifier id names the task and its revision, as Python's do", () => {
	expect(verifierId("T8", 3)).toBe("bench-T8-f68289d09dd5");
	expect(verifierId("T8", 4)).not.toBe(verifierId("T8", 3));
});

test("numbers are read as digits or as words up to twelve", () => {
	expect([...numbersIn("I count Five cows, maybe 5")]).toEqual([5]);
	expect([...numbersIn("two or 3")].toSorted()).toEqual([2, 3]);
	expect([...numbersIn("none at all")]).toEqual([]);
});

test("exactly ends at the count once it stays for the quiet time, and overshooting ends the run", () => {
	const exactly = score("minecraft.custom:minecraft.bell_ring", 3, true);

	const settled = feed(
		scoringOf(exactly, noChat),
		still(60, 1, [0, 0, 0]),
		scoreAt([
			[0, 0],
			[5, 3],
		]),
	);

	const over = feed(
		scoringOf(exactly, noChat),
		still(60, 1, [0, 0, 0]),
		scoreAt([
			[0, 0],
			[5, 3],
			[10, 4],
		]),
	);

	const short = feed(
		scoringOf(exactly, noChat),
		still(20, 1, [0, 0, 0]),
		scoreAt([
			[0, 0],
			[5, 3],
		]),
	);

	expect([settled.end, settled.played, settled.score.fields.time_to_done_s, settled.score.fields.done]).toEqual(["done", 36, 5, true]);
	expect([over.end, over.score.fields.done]).toEqual(["overshot", false]);
	expect([short.end, short.score.fields.done, short.score.fields.time_to_done_s]).toEqual([undefined, false, null]);
});

test("a score's objective is made for the run and removed after", () => {
	const spec = score("minecraft.killed:minecraft.zombie", 1);
	const rcon = scriptedRcon(() => "");

	Effect.runSync(Effect.provide(Effect.andThen(prepare(spec), clear(spec)), rcon.layer));

	expect(rcon.commands).toEqual(["scoreboard objectives remove bench_score", "scoreboard objectives add bench_score minecraft.killed:minecraft.zombie", "scoreboard objectives remove bench_score"]);
});

const asking = (lines: ReadonlyArray<ChatLine>) => Effect.succeed(lines);

test("only the player's first line after the question is the answer, and a number alone is right", () => {
	const question = "how many cows are in the pen?";
	const spec = answer("tb_helper", question, 4);
	const asked = (reply: ReadonlyArray<ChatLine>) => feed(scoringOf(spec, asking([{ player: "lamo", message: "4" }, { player: "tb_helper", message: question }, ...reply])), still(3, 1, [0, 0, 0]));

	expect(asked([{ player: "lamo", message: "4" }]).end).toBe("done");
	expect(
		asked([
			{ player: "lamo", message: "I see four" },
			{ player: "lamo", message: "4" },
		]).end,
	).toBe("done");
	expect(
		asked([
			{ player: "lamo", message: "3 or 4" },
			{ player: "lamo", message: "4" },
		]).end,
	).toBe("answered");
	expect(asked([]).score.fields).toEqual({ done: false, time_to_done_s: null, bench: { asked_s: 1, said: null, answer: 4 } });
});

test("the player's whisper to anyone answers like public chat, and other commands and a whisper with no text are not chat", () => {
	const question = "how many cows are in the pen?";
	const spec = answer("tb_helper", question, 4);
	const event = (player: string, type: string, field: string, text: string) => ({ tick: 1, ms: 1, player, type, [field]: text });

	const heard = (...events: ReadonlyArray<ReturnType<typeof event>>) => feed(scoringOf(spec, asking(events.flatMap((each) => spokenIn(each) ?? []))), still(3, 1, [0, 0, 0]));

	const asked = event("tb_helper", "chat", "message", question);

	expect(heard(asked, event("lamo", "command", "command", "/msg tb_helper There are 4 cows in the pen.")).end).toBe("done");
	expect(heard(asked, event("lamo", "command", "command", "/minecraft:w someone_else four")).end).toBe("done");
	expect(heard(asked, event("lamo", "command", "command", "/tell tb_helper 3")).end).toBe("answered");
	expect(heard(asked, event("lamo", "command", "command", "/give lamo 4 stone"), event("lamo", "command", "command", "/msg tb_helper"), event("lamo", "chat", "message", "4")).end).toBe("done");
	expect(heard(asked, event("lamo", "command", "command", "/msg tb_helper 4")).score.fields.bench).toMatchObject({ said: "4" });
});

test("what is counted before the first poll counts, and peak rate counts every criterion and never ends the run", () => {
	const spec = peakRate(["minecraft.mined:minecraft.oak_log", "minecraft.mined:minecraft.birch_log"]);
	const fed = feed(scoringOf(spec, noChat), still(20, 5, [0, 0, 0]), (command, at) => `lamo has ${command.endsWith("bench_rate0") ? at : 2} [x]`);

	expect(fed.end).toBeUndefined();
	expect(fed.score.fields.bench?.["samples"]).toEqual([
		[0, 0],
		[0, 2],
		[5, 7],
		[10, 12],
		[15, 17],
		[20, 22],
	]);
	expect(fed.score.fields.rewards).toEqual({ peak_rate: 4.4 });
});

const samples = gs.arrays(gs.tuples(gs.integers({ minValue: 0, maxValue: 50 }), gs.integers({ minValue: 0, maxValue: 30 })), { maxSize: 30 }).map((steps) => {
	let at = 0;
	let count = 0;

	return steps.map(([wait, gain]) => {
		at += wait;
		count += gain;

		return [at, count] as const;
	});
});

test("peak rate never beats the most any window holds, and a burst is not stretched to a whole window", () => {
	hegel.test((tc) => {
		const run = tc.draw(samples);
		const windowS = tc.draw(gs.sampledFrom([60, 300]));
		const gains = run.flatMap(([start, before], i) => run.slice(i + 1).flatMap(([at, after]) => (at - start <= windowS ? [after - before] : [])));

		expect(peakRateOf(run, windowS)).toBe(Math.round((Math.max(0, ...gains) / (windowS / 60)) * 1000) / 1000);
	});
});

test("a one-life run ends at the first death, and every bench run reports how far the player got, the last poll included", () => {
	const reply = (command: string, at: number) => (command.endsWith(" deaths") ? (at >= 3 ? "lamo has 1 [deaths]" : "none is set") : "Test failed");

	const fed = feed(
		benchScoring({ kind: "Advancement", poll_s: 1, advancement: "minecraft:story/root" }, noChat, [0, 0], true),
		[
			[0, [0, 70, 0]],
			[1, [3, 70, 4]],
			[2, [1, 70, 1]],
			[3, [9, 70, 9]],
		],
		reply,
	);

	expect(fed.end).toBe("died");
	expect(fed.score.fields).toEqual({ milestones: {}, done: false, time_to_done_s: null, bench: { max_distance_from_start: 12.7 } });
});

const MILESTONES = [
	{ name: "stone_age", advancement: "minecraft:story/mine_stone" },
	{ name: "acquire_hardware", advancement: "minecraft:story/smelt_iron" },
];

const ironSword = goalAndBonus("minecraft:iron_sword", { item: "minecraft:iron_ingot", field: "iron_ingots_held" }, MILESTONES);

const found = (count: number) => (count > 0 ? `Found ${count} matching item(s) on player lamo` : "No items were found on player lamo");

/** A poll's inventory: whether the sword is carried, and how many ingots. */
const inventory = gs.tuples(gs.booleans(), gs.integers({ minValue: 0, maxValue: 64 }));

test("the goal is done at the first poll that sees the sword, the run goes on, the bonus is what the last poll counted, and each milestone keeps its first time", () => {
	hegel.test((tc) => {
		const polls = tc.draw(gs.arrays(inventory, { minSize: 1, maxSize: 20 }));
		const granted = MILESTONES.map((each) => ({ ...each, at: tc.draw(gs.integers({ minValue: 0, maxValue: 25 })) }));
		const last = polls.length - 1;

		const reply = (command: string, at: number): string => {
			const [sword = false, ingots = 0] = polls[at] ?? [];
			const milestone = granted.find((each) => command.includes(`{${each.advancement}=true}`));

			if (milestone !== undefined) return milestone.at <= at ? "Test passed" : "Test failed";

			return found(command.startsWith("clear lamo minecraft:iron_sword") ? Number(sword) : ingots);
		};

		const fed = feed(scoringOf(ironSword, noChat), still(last, 1, [0, 0, 0]), reply);
		const swordAt = polls.findIndex(([sword]) => sword);
		const asked = (text: string) => fed.commands.filter((command) => command.includes(text)).length;

		expect([fed.end, fed.played]).toEqual([undefined, polls.length]);
		expect(fed.score.fields).toEqual({
			done: swordAt >= 0,
			time_to_done_s: swordAt >= 0 ? swordAt : null,
			milestones: Object.fromEntries(granted.flatMap((each) => (each.at <= last ? [[each.name, each.at]] : []))),
			rewards: { iron_ingots_held: polls[last]?.[1] ?? 0 },
			bench: { iron_ingots_held: polls[last]?.[1] ?? 0 },
		});
		expect(asked("minecraft:iron_sword")).toBe(swordAt >= 0 ? swordAt + 1 : polls.length);
		expect(granted.map((each) => asked(each.advancement))).toEqual(granted.map((each) => Math.min(each.at, last) + 1));
	});
});

test("an advancement with milestones records each at the first poll the player has it and ends at the goal; one without asks only for the goal", () => {
	const granted = { "minecraft:story/mine_stone": 1, "minecraft:story/smelt_iron": 3, "minecraft:story/enter_the_nether": 4 };
	const reply = (command: string, at: number) => (Object.entries(granted).some(([name, from]) => command.includes(`{${name}=true}`) && at >= from) ? "Test passed" : "Test failed");
	const withSteps = feed(scoringOf(advancement("minecraft:story/enter_the_nether", MILESTONES), noChat), still(6, 1, [0, 0, 0]), reply);
	const plain = feed(scoringOf(advancement("minecraft:story/enter_the_nether"), noChat), still(6, 1, [0, 0, 0]), reply);

	expect([withSteps.end, withSteps.score.fields]).toEqual([
		"done",
		{ done: true, time_to_done_s: 4, milestones: { stone_age: 1, acquire_hardware: 3 }, rewards: { milestone_fraction: 1 }, bench: {} },
	]);
	expect([plain.end, plain.score.fields, plain.commands.length]).toEqual(["done", { done: true, time_to_done_s: 4, bench: {} }, 5]);

	const short = feed(scoringOf(advancement("minecraft:story/enter_the_nether", MILESTONES), noChat), still(2, 1, [0, 0, 0]), reply);

	expect([short.end, short.score.fields.done, short.score.fields.rewards]).toEqual([undefined, false, { milestone_fraction: 0.5 }]);
});
