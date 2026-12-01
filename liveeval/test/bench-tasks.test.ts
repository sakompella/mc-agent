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
	expect(Object.fromEntries(TASKS.map((each) => [each.name, each.revision]))).toEqual({ T1: 1, T3: 2, T4: 2, T5: 2, T6: 2, T7: 3, T8: 5, T9a: 1, T9b: 2, T10: 2, T11: 2, T12: 2, T13: 2 });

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

test("T13's milestones are the advancements on the way to the sword in order, then the sword, and the other tasks have none", async () => {
	const { milestones } = task("T13");

	expect(milestones?.map(({ title }) => title)).toEqual(["Stone Age", "Getting an Upgrade", "Acquire Hardware", "an iron sword"]);
	expect(milestones?.at(-1)?.item).toBe("iron_sword");
	expect(TASKS.filter((each) => each.milestones !== undefined).map((each) => each.name)).toEqual(["T13"]);
});
