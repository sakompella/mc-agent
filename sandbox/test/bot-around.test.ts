import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { After, Mcsdk } from "../../mcsdk/src/public.ts";
import type { BotOutcome, StepResult } from "../../mcsdk/src/public-bot.ts";
import { type GroveBlock, type Mob, World } from "./sim/world.ts";
import { type SimRun, simRun } from "./support.ts";

const afterOf = async <A extends After>(stepped: BotOutcome<StepResult<A>>): Promise<A> => (await stepped.unwrap("the step").after).unwrap("its after");

const START = { x: 8.3, z: -3.6 };

const log = (east: number, south: number): GroveBlock => ({ name: "oak_log", x: START.x + east, z: START.z + south, height: 1 });

const zombie = (east: number, south: number): Mob => ({ kind: "zombie", x: START.x + east, z: START.z + south, hits: 0 });

/** A run whose spec has `agent.sight: "around"`: the around read and the crosshair, but not the frame's visible surfaces, so only `around` shows a block that is not under the crosshair. */
describe("sight around against the game simulator", () => {
	let run: SimRun;
	let sdk: Mcsdk;

	const newestSeq = async (): Promise<number> => (await run.sim.newestFrame(false)).unwrap("frame")?.ref.seq ?? 0;

	/** Holds attack for `durationMs` and waits for its release. */
	const attack = async (durationMs: number): Promise<void> => {
		const held = (await sdk.core.interact({ hold: "attack", durationMs })).unwrap("attack");

		(await held.settled).unwrap("settled");
	};

	const fresh = async (grove: GroveBlock[], mobs: Mob[] = [], yaw = 0): Promise<void> => {
		const { world } = run;

		world.screen = "game";
		Object.assign(world, { health: 20, air: null, hunger: 20, selected: 0, boxedIn: false, feet: { x: START.x, y: 64, z: START.z }, grove, mobs });
		world.aim(0, { yaw, pitch: 0 });
		world.items.clear();
		world.drops.length = 0;
		world.swungAt.clear();
		const drawn = await newestSeq();

		while ((await newestSeq()) <= drawn) await Bun.sleep(10);
	};

	beforeAll(async () => {
		run = await simRun(new World([], { autoRespawnMs: null }), { crosshair: "world", around: "world", reads: ["crosshair", "around"] });
		sdk = await run.control();
	});

	afterAll(async () => {
		await run.stop();
	});

	test("observe has what is in sight in every direction with its heading, nearest first, and the state line names the useful ones", async () => {
		await fresh([log(0, -6), log(-7, 0), log(0, 8)], [zombie(5, 0)]);
		const seen = (await sdk.core.observe({ reads: ["around"] })).unwrap("observe");

		expect(seen.around?.blocks.map(({ blocks, heading }) => [Math.round(blocks), heading])).toEqual([
			[6, "behind"],
			[7, "right"],
			[8, "ahead"],
		]);
		expect(seen.around?.entities.map(({ kind, heading }) => [kind, heading])).toEqual([["zombie", "left"]]);
		const text = (await sdk.core.state()).unwrap("state").text;

		expect(text).toContain("around: ");
		expect(text).toMatch(/oak_log \d+ behind/);
		expect(text).toMatch(/zombie 5 left/);
	});

	test("gather facing away from the trees finds them by around, turns to one, walks until the crosshair is on it and only then mines", async () => {
		await fresh([log(0, -7), log(6, 0)]);
		const after = await afterOf(await sdk.bot.gather("oak_log", { count: 2 }));

		expect(after.endedBy).toBe("done");
		expect(after.got).toBe(2);
		expect(after.skipped).toEqual([]);
		// Attack stays held until a frame shows the crosshair changed, so a tick can land on the air after the log broke: that swing hits nothing, and the check is that no block but the log was swung at.
		expect([...run.world.swungAt].filter((name) => name !== "nothing")).toEqual(["oak_log"]);
		expect(run.world.grove).toEqual([]);
	}, 40_000);

	test("a block that around names but the crosshair is not on is not mined by mine or by an attack held, and is once the camera is turned to it", async () => {
		await fresh([log(0, -4)]);
		const refused = await sdk.bot.mine({ maxMs: 3000 });

		expect(refused.isErr()).toBe(true);
		expect(refused.isErr() ? refused.error.kind : "").toBe("NoTarget");
		await attack(2500);
		expect(run.world.grove?.length).toBe(1);
		expect(run.world.grove?.[0]?.broken).toBeUndefined();
		expect(run.world.drops).toEqual([]);

		const seen = (await sdk.core.observe({ reads: ["around"] })).unwrap("observe");
		const target = seen.around?.blocks[0];

		expect(target?.name).toBe("oak_log");
		(await sdk.core.look(target!.turn)).unwrap("look");
		const mined = await afterOf(await sdk.bot.mine({ maxMs: 6000 }));

		expect(mined.endedBy).not.toBe("limit");
		expect(run.world.grove).toEqual([]);
	}, 30_000);

	test("an entity that around names but the crosshair is not on is not attacked, and is hit once the camera is turned to it", async () => {
		const mob = zombie(0, -2);

		await fresh([], [mob]);
		await attack(2500);
		expect(mob.hits).toBe(0);
		expect([...run.world.swungAt]).toEqual(["nothing"]);

		const seen = (await sdk.core.observe({ reads: ["around"] })).unwrap("observe");
		const target = seen.around?.entities[0];

		expect(target?.kind).toBe("zombie");
		(await sdk.core.look(target!.turn)).unwrap("look");
		await attack(1500);
		expect(mob.hits).toBeGreaterThan(0);
	}, 30_000);

	test("gather breaks the leaves that stand on the line to its log, with the crosshair on each as it breaks, and the stick they drop is not a log", async () => {
		await fresh([{ name: "oak_leaves", x: START.x, z: START.z + 2, height: 2, floor: 1 }, log(0, 5), { name: "oak_leaves", x: START.x + 3, z: START.z + 3, height: 2, floor: 1 }]);
		const after = await afterOf(await sdk.bot.gather("oak_log", { count: 1 }));

		expect(after.endedBy).toBe("done");
		expect(after.got).toBe(1);
		expect(after.leaves).toBe(1);
		expect(after.gained).toEqual([{ name: "oak_log", count: 1 }]);
		expect([...run.world.swungAt].filter((name) => name !== "nothing").toSorted()).toEqual(["oak_leaves", "oak_log"]);
		expect(run.world.grove?.map(({ name }) => name)).toEqual(["oak_leaves"]);
		expect(run.world.grove?.[0]?.x).toBe(START.x + 3);
		expect(run.world.grove?.[0]?.broken).toBeUndefined();
	}, 40_000);

	test("gather breaks no block that is not leaves: a stone on the line to the log is left, and the log is given up", async () => {
		await fresh([{ name: "stone", x: START.x, z: START.z + 2, height: 2 }, log(0, 5)]);
		const after = await afterOf(await sdk.bot.gather("oak_log", { count: 1 }));

		expect(after.got).toBe(0);
		expect(after.leaves).toBe(0);
		expect(after.endedBy).toBe("no-target");
		expect(run.world.swungAt.has("stone")).toBe(false);
		expect(run.world.grove?.some(({ name }) => name === "stone")).toBe(true);
	}, 40_000);

	test("gather for leaves themselves does not clear leaves first: they are its block", async () => {
		await fresh([{ name: "oak_leaves", x: START.x, z: START.z + 4, height: 1 }]);
		const after = await afterOf(await sdk.bot.gather("oak_leaves", { count: 1 }));

		expect(after.endedBy).toBe("done");
		expect(after.leaves).toBe(0);
		expect(after.tried).toBe(1);
	}, 40_000);

	test("gather with nothing of its block in sight in any direction ends no-target without turning round", async () => {
		await fresh([{ name: "stone", x: START.x, z: START.z + 5, height: 1 }]);
		const turned = run.world.camera();
		const after = await afterOf(await sdk.bot.gather("oak_log", { count: 1 }));

		expect(after.endedBy).toBe("no-target");
		expect(after.got).toBe(0);
		expect(run.world.camera()).toEqual(turned);
	}, 20_000);
});
