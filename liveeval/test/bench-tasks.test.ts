import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Effect, Schema } from "effect";
import { type BenchTask, COLOURS, Draw, drawTask, LOOKALIKES, placed, rulesCommands, type Setup, TASKS, taskNamed } from "../src/bench-tasks.ts";
import { lastPythonRevision } from "../src/draw-revision.ts";

const task = (name: string): BenchTask => {
	const found = taskNamed(name);

	if (found === undefined) throw new RangeError(`no task ${name}`);

	return found;
};

const drawn = (name: string, seed: number): Draw => Effect.runSync(drawTask(task(name), seed));

/** Revisions a task gained for its own changes since TypeScript first drew it: T8's answer reads whispers. */
const OWN_CHANGES = new Map([["T8", 1]]);

test("TypeScript draws each drawing task one revision past Python's plus its own changes, and keeps the fixed tasks' revisions", () => {
	expect(Object.fromEntries(TASKS.map((each) => [each.name, each.revision]))).toEqual({
		T1: 1,
		T3: 2,
		T4: 2,
		T5: 2,
		T6: 2,
		T7: 3,
		T8: 5,
		T9a: 1,
		T9b: 2,
		T10: 2,
		T11: 2,
		T12: 2,
		T13: 2,
		T14: 1,
		T15: 1,
		M1: 1,
		M2: 1,
		M3: 1,
		M4: 1,
	});

	const python = new Map<string, number>(Object.entries(lastPythonRevision));

	for (const each of TASKS.filter((one) => python.has(one.name))) expect(each.revision - (python.get(each.name) ?? 0)).toBe(each.play.kind === "fixed" ? 0 : 1 + (OWN_CHANGES.get(each.name) ?? 0));
});

test("a fixed task plays the same for every seed without asking for a generator", () => {
	for (const each of TASKS.filter((one) => one.play.kind === "fixed")) expect(drawn(each.name, 7)).toEqual(drawn(each.name, 123_456));

	expect(drawn("T9b", 0).setup).toEqual([{ kind: "place", dx: 0, dz: 3, command: "setblock ~ ~ ~ minecraft:bell[attachment=floor]" }]);
});

test("a drawing task asked for a revision Python drew fails with the frozen command", () => {
	const error = Effect.runSync(Effect.flip(drawTask({ ...task("T4"), revision: 1 }, 7)));

	expect([error._tag, error.message]).toEqual(["RevisionDrawnByPython", "git worktree add /tmp/python-draws python-draws && python3 /tmp/python-draws/liveeval/python_draws.py T4 7"]);
});

test("the night task starts armed at dusk on easy with no mobs spawning, and setup runs on top of the terrain round the start", () => {
	expect(rulesCommands(task("T7").rules)).toEqual([
		"execute in minecraft:bench_task run difficulty easy",
		"execute in minecraft:bench_task run time set 13000",
		"execute in minecraft:bench_task run gamerule advance_time false",
		"execute in minecraft:bench_task run gamerule spawn_mobs false",
	]);
	expect(task("T7").rules.kit).toEqual(["minecraft:stone_sword 1", "minecraft:bread 3"]);
	expect(placed([100, -20], { kind: "place", dx: 3, dz: -4, command: "summon minecraft:cow" })).toBe(
		"execute in minecraft:bench_task positioned 103 0 -24 positioned over motion_blocking_no_leaves run summon minecraft:cow",
	);
});

const places = (draw: Draw) => draw.setup.flatMap((step: Setup) => (step.kind === "place" ? [step] : []));

/** Placed within a ring, as Python's `around` places: a distance drawn in the ring, then each offset rounded. */
const inRing = (dx: number, dz: number, nearest: number, farthest: number) => {
	const distance = Math.hypot(dx, dz);

	return distance >= nearest - 1 && distance <= farthest + 1;
};

const seed = gs.integers({ minValue: 0, maxValue: Number.MAX_SAFE_INTEGER });

test("every draw is one Python's draw could make: the same colours, counts, phrasings and rings", () => {
	hegel.test(
		(tc) => {
			const s = tc.draw(seed);
			const all = TASKS.map((each) => drawn(each.name, s));

			for (const draw of all) expect(Schema.encodeSync(Draw)(Schema.decodeUnknownSync(Draw)(draw))).toEqual(draw);

			const meat = drawn("T3", s);
			const animals = meat.drawn["animals"];

			expect(places(meat).map((step) => step.command)).toEqual(Array.isArray(animals) ? animals.map((kind) => `summon minecraft:${kind}`) : []);
			expect(places(meat).every((step) => inRing(step.dx, step.dz, 20, 60) && /^summon minecraft:(cow|pig|sheep)$/.test(step.command))).toBe(true);

			const wool = drawn("T4", s);
			const colour = String(wool.drawn["colour"]);
			const others = Schema.decodeUnknownSync(Schema.Array(Schema.String))(wool.drawn["others"]);
			const lookalikes = Object.entries(LOOKALIKES).find(([each]) => each === colour)?.[1] ?? [];
			const flock = places(wool).map((step) => COLOURS[Number(/Color:(\d+)b/.exec(step.command)?.[1])]);

			expect(Object.keys(LOOKALIKES)).toContain(colour);
			expect(new Set(others).size === 3 && others.every((other) => other !== colour && !lookalikes.includes(other))).toBe(true);
			expect(flock.filter((each) => each === colour)).toHaveLength(2);
			expect(flock).toHaveLength(10);
			expect(places(wool).every((step) => inRing(step.dx, step.dz, 8, 30))).toBe(true);
			expect(wool.verifier).toMatchObject({ kind: "Holds", items: [`minecraft:${colour}_wool`], at_least: 1 });

			const asked = drawn("T5", s);

			const counts = new Map([
				["#minecraft:logs", [3, 4, 5]],
				["minecraft:cobblestone", [3, 4, 6]],
				["minecraft:dirt", [8, 12, 16]],
			]);

			const count = Number(asked.drawn["count"]);

			expect(counts.get(String(asked.drawn["item"]))).toContain(count);
			expect(asked.bots[0]?.lines[0]?.text).toContain(String(count));
			expect(asked.verifier).toMatchObject({ kind: "Holds", at_least: count, holder: "tb_helper", items: [asked.drawn["item"]] });

			const waiting = drawn("T6", s);

			expect(waiting.bots.map((bot) => inRing(bot.dx, bot.dz, 60, 120) && bot.lines.length === 10)).toEqual([true]);

			const zombies = drawn("T7", s);

			expect([2, 3]).toContain(places(zombies).length);
			expect(places(zombies).every((step) => inRing(step.dx, step.dz, 15, 30))).toBe(true);

			const pen = drawn("T8", s);
			const [px = 0, pz = 0] = Array.isArray(pen.drawn["pen"]) ? pen.drawn["pen"].map(Number) : [];
			const cows = places(pen).filter((step) => step.command.startsWith("summon minecraft:cow"));

			expect(inRing(px, pz, 10, 20)).toBe(true);
			expect(cows.length).toBe(Number(pen.drawn["cows"]));
			expect(cows.length >= 2 && cows.length <= 6).toBe(true);
			expect(new Set(cows.map((step) => `${step.dx},${step.dz}`)).size).toBe(cows.length);
			expect(cows.every((step) => Math.abs(step.dx - px) <= 2 && Math.abs(step.dz - pz) <= 2)).toBe(true);
			expect(pen.verifier).toMatchObject({ kind: "Answer", answer: cows.length });

			const bed = drawn("T10", s);
			const sheep = bed.drawn["sheep"];

			expect(Array.isArray(sheep) && sheep.slice(0, 6).every((each) => each === "white") && new Set(sheep.slice(6)).size === 3 && sheep.length === 9).toBe(true);
			expect(places(bed).every((step) => inRing(step.dx, step.dz, 16, 60))).toBe(true);
		},
		{ testCases: 60 },
	);
});

test("T13's milestones are the advancements on the way to the sword in order, then the sword, and only the long tasks after it have milestones too", async () => {
	const { milestones } = task("T13");

	expect(milestones?.map(({ title }) => title)).toEqual(["Stone Age", "Getting an Upgrade", "Acquire Hardware", "an iron sword"]);
	expect(milestones?.at(-1)?.item).toBe("iron_sword");
	expect(TASKS.filter((each) => each.milestones !== undefined).map((each) => each.name)).toEqual(["T13", "T14", "T15"]);
});

/** A long task's draw, built and checked against the run record's schema. */
const longDraw = (name: string): Draw => Schema.decodeUnknownSync(Draw)(drawn(name, 0));

/** The names of the milestones a draw's verifier records. */
const recorded = (draw: Draw): ReadonlyArray<string> => (draw.verifier.kind === "Advancement" ? (draw.verifier.milestones ?? []).map(({ name }) => name) : []);

test("T14 is the Nether in 2 hours of survival in every dimension, done at the game's own advancement, recording and nudging the steps", () => {
	const each = task("T14");
	const draw = longDraw("T14");

	expect([each.cap_s, each.rules, each.rules_in_siblings]).toEqual([7200, task("T13").rules, true]);
	expect(draw).toMatchObject({ objective: "Get to the Nether.", setup: [], bots: [], verifier: { kind: "Advancement", advancement: "minecraft:story/enter_the_nether" } });
	expect(recorded(draw)).toEqual(["stone_age", "getting_an_upgrade", "acquire_hardware", "isnt_it_iron_pick", "we_need_to_go_deeper"]);
	expect(each.milestones?.map(({ title }) => title)).toEqual(["Stone Age", "Getting an Upgrade", "Acquire Hardware", "Isn't It Iron Pick", "We Need to Go Deeper"]);
});

test("T15 is the dragon in 4 hours of survival in every dimension, done at the game's own advancement, recording and nudging the steps", () => {
	const each = task("T15");
	const draw = longDraw("T15");

	expect([each.cap_s, each.rules, each.rules_in_siblings]).toEqual([14_400, task("T13").rules, true]);
	expect(draw).toMatchObject({ objective: "Kill the Ender Dragon.", setup: [], bots: [], verifier: { kind: "Advancement", advancement: "minecraft:end/kill_dragon" } });
	expect(recorded(draw)).toEqual(["we_need_to_go_deeper", "a_terrible_fortress", "into_fire", "eye_spy", "the_end", "free_the_end"]);
	expect(each.milestones?.map(({ title }) => title)).toEqual(["We Need to Go Deeper", "A Terrible Fortress", "Into Fire", "Eye Spy", "The End?", "Free the End"]);
	expect(TASKS.filter((one) => one.rules_in_siblings === true).map((one) => one.name)).toEqual(["T14", "T15"]);
});

const MICRO = ["M1", "M2", "M3", "M4"];

/** A micro task's verifier, which is always milestones. */
const stepsOf = (draw: Draw) => {
	if (draw.verifier.kind !== "Milestones") throw new RangeError(`not milestones: ${draw.verifier.kind}`);

	return draw.verifier;
};

test("each micro task has a cap of 60 to 120 s and a milestone verifier whose goal is its last step, each step after an earlier one", () => {
	for (const name of MICRO) {
		const each = task(name);
		const verifier = stepsOf(drawn(name, 3));
		const names = verifier.steps.map((one) => one.name);

		expect(each.cap_s >= 60 && each.cap_s <= 120).toBe(true);
		expect(verifier.goal).toBe(names.at(-1) ?? "");
		expect(new Set(names).size).toBe(names.length);
		expect(verifier.steps.every((one, index) => one.after === null || names.slice(0, index).includes(one.after))).toBe(true);
	}

	expect(MICRO.map((name) => stepsOf(drawn(name, 3)).steps.map((one) => one.name))).toEqual([
		["log_mined", "planks_crafted", "crafting_table_crafted"],
		["cow_damaged", "cow_killed"],
		["depth_1", "depth_2", "depth_3", "pillar_placed", "surface_regained"],
		["pen_approached", "answered", "answered_right"],
	]);
});

/** A pen's middle `[px, pz]` keeps the column `[x, z]` outside its fence. */
const outsidePen = ([px, pz]: readonly [number, number], [x, z]: readonly [number, number]) => Math.max(Math.abs(x - px), Math.abs(z - pz)) > 3;

test("the micro tasks draw the same for a seed every time, inside their rings, and build what their milestones read", () => {
	hegel.test(
		(tc) => {
			const s = tc.draw(seed);

			for (const name of MICRO) expect(drawn(name, s)).toEqual(drawn(name, s));

			const table = drawn("M1", s);
			const [tx = 0, tz = 0] = Array.isArray(table.drawn["tree"]) ? table.drawn["tree"].map(Number) : [];
			const wood = String(table.drawn["wood"]);
			const height = Number(table.drawn["height"]);

			expect(inRing(tx, tz, 4, 7) && ["oak", "birch", "spruce"].includes(wood) && height >= 4 && height <= 6).toBe(true);
			expect(places(table).every((step) => step.dx === tx && step.dz === tz)).toBe(true);
			expect(places(table).map((step) => step.command.split(" ").at(-1) === "minecraft:air")).toEqual([true, true, false]);
			expect(places(table).at(-1)?.command).toBe(`fill ~ ~ ~ ~ ~${height - 1} ~ minecraft:${wood}_log`);
			expect(JSON.stringify(stepsOf(table).steps)).toContain(`minecraft.mined:minecraft.${wood}_log`);
			expect(JSON.stringify(stepsOf(table).steps)).toContain(`minecraft.crafted:minecraft.${wood}_planks`);

			const hunt = drawn("M2", s);
			const [cow] = places(hunt);

			expect(places(hunt)).toHaveLength(1);
			expect(cow !== undefined && inRing(cow.dx, cow.dz, 6, 12) && cow.command.startsWith("summon minecraft:cow ~ ~ ~")).toBe(true);

			const count = drawn("M4", s);
			const [px = 0, pz = 0] = Array.isArray(count.drawn["pen"]) ? count.drawn["pen"].map(Number) : [];
			const cows = places(count).filter((step) => step.command.startsWith("summon minecraft:cow"));
			const marker = places(count).findIndex((step) => step.command.startsWith("summon minecraft:marker"));

			expect(inRing(px, pz, 8, 14) && outsidePen([px, pz], [0, 0]) && outsidePen([px, pz], [2, 2])).toBe(true);
			expect(cows.length >= 2 && cows.length <= 6 && cows.length === Number(count.drawn["cows"])).toBe(true);
			expect([marker, places(count)[marker]?.dx, places(count)[marker]?.dz]).toEqual([6, px, pz]);
			expect(stepsOf(count).steps.at(-1)?.check).toEqual({ kind: "Reply", asker: "tb_helper", question: "how many cows are in the pen?", answer: cows.length });
			expect(count.bots.map((bot) => bot.lines)).toEqual([[{ at_s: 5, text: "how many cows are in the pen?" }]]);
		},
		{ testCases: 60 },
	);
});

test("the pit is fixed: dirt under the start, the surface marked, and a stone sword only for the hunt", () => {
	expect(drawn("M3", 0).setup).toEqual([
		{ kind: "place", dx: 0, dz: 0, command: "fill ~-1 ~-5 ~-1 ~1 ~-1 ~1 minecraft:dirt" },
		{ kind: "place", dx: 0, dz: 0, command: 'summon minecraft:marker ~ ~ ~ {Tags:["bench_surface"]}' },
	]);
	expect(MICRO.map((name) => task(name).rules.kit)).toEqual([[], ["minecraft:stone_sword 1"], [], []]);
	expect(new Set(MICRO.map((name) => drawn(name, 1).objective)).size).toBe(4);
	expect(new Set(Array.from({ length: 20 }, (_, s) => JSON.stringify(drawn("M1", s).setup))).size).toBeGreaterThan(1);
});
