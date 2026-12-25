import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { gatherStep } from "../../mcsdk/src/gather.ts";
import type { After, Mcsdk, Observation } from "../../mcsdk/src/public.ts";
import type { BotOutcome, GatherAfter, StepResult } from "../../mcsdk/src/public-bot.ts";
import { type GroveBlock, World } from "./sim/world.ts";
import { type SimRun, simRun } from "./support.ts";

const afterOf = async <A extends After>(stepped: BotOutcome<StepResult<A>>): Promise<A> => (await stepped.unwrap("the step").after).unwrap("its after");

const failureOf = (outcome: BotOutcome<unknown>) => {
	if (outcome.isOk()) throw new Error("the call was not refused");

	return outcome.error;
};

const log = (x: number, z: number, height = 1): GroveBlock => ({ name: "oak_log", x, z, height });

/** Where the player starts, facing south: a block at `south` and `east` of it is that far ahead and to the left of the view. */
const START = { x: 8.3, z: -3.6 };

const at = (east: number, south: number, height = 1): GroveBlock => log(START.x + east, START.z + south, height);

describe("gather and cancellation against the game simulator", () => {
	let run: SimRun;
	let sdk: Mcsdk;

	/** The world at rest in the game screen, facing south from its start, with the grove and the inventory `setup` gives it. */
	const fresh = async (grove: GroveBlock[], setup: (world: World) => void = () => undefined): Promise<void> => {
		const { world } = run;

		world.screen = "game";
		Object.assign(world, { health: 20, air: null, hunger: 20, selected: 0, boxedIn: false, feet: { x: START.x, y: 64, z: START.z }, grove });
		world.aim(0, { yaw: 0, pitch: 0 });
		world.items.clear();
		world.drops.length = 0;
		setup(world);
		await Bun.sleep(150);
	};

	beforeAll(async () => {
		run = await simRun(new World([], { autoRespawnMs: null }), { crosshair: "world", visibleSurfaces: "world", reads: ["crosshair", "visibleSurfaces"] });
		sdk = await run.control();
	});

	afterAll(async () => {
		await run.stop();
	});

	test("a screen change between targeting and mining ends gather without reporting success", async () => {
		await fresh([at(0, 2)]);
		const frame = await sdk.core.observe();

		for (const kind of ["death", "inventory"] as const) {
			let first = true;

			const observe = async () =>
				frame.map((seen): Observation => {
					if (!first) return { ...seen, screen: { id: 2, kind }, crosshair: { kind: "nothing" } };
					first = false;

					return { ...seen, screen: { id: 1, kind: "game" }, crosshair: { kind: "target", name: "oak_log", blocks: 2, inReach: true } };
				});

			const step = await gatherStep({ core: sdk.core, observe, poll: observe, has: () => true }, "oak_log", { count: 3 });
			const after = (await step.unwrap().after).unwrap();

			expect(after.gathered?.got).toBe(0);
			expect(after.endedBy).toBe(kind === "death" ? "death" : "screen");
		}
	});

	test("gather turns to the nearest log in view, walks until it is in reach, mines it and picks it up, then turns round for the next", async () => {
		await fresh([at(0, 6), at(-7, 0)]);
		const after: GatherAfter = await afterOf(await sdk.bot.gather("oak_log", { count: 2 }));

		expect(after.endedBy).toBe("done");
		expect(after.got).toBe(2);
		expect(after.gained).toEqual([{ name: "oak_log", count: 2 }]);
		expect(after.tried).toBe(2);
		expect(after.skipped).toEqual([]);
		expect(run.world.grove).toEqual([]);
		expect(run.sim.heldKeys).toEqual([]);
	}, 40_000);

	test("gather stops at count even though more are in view", async () => {
		await fresh([at(0, 5), at(2, 7), at(-2, 9)]);
		const after = await afterOf(await sdk.bot.gather("oak_log", { count: 1 }));

		expect(after.endedBy).toBe("done");
		expect(after.got).toBe(1);
		expect(run.world.grove?.length).toBe(2);
	}, 30_000);

	test("gather ends no-target after turning once round when no more of the block is in sight", async () => {
		await fresh([at(0, 5)]);
		const after = await afterOf(await sdk.bot.gather("oak_log", { count: 3 }));

		expect(after.endedBy).toBe("no-target");
		expect(after.got).toBe(1);
		expect(after.skipped).toEqual([]);
	}, 40_000);

	test("a log it cannot walk to is skipped as blocked and the next one is gathered", async () => {
		const wall = Array.from({ length: 7 }, (_, i): GroveBlock => ({ name: "water", x: START.x - 3 + i, z: START.z + 3, height: 1, barrier: true }));

		await fresh([...wall, at(0, 9), at(8, 1)]);
		const after = await afterOf(await sdk.bot.gather("oak_log", { count: 1 }));

		expect(after.endedBy).toBe("done");
		expect(after.got).toBe(1);
		expect(after.tried).toBe(2);
		expect(after.skipped).toMatchObject([{ reason: "blocked" }]);
		expect(run.world.grove?.some((block) => block.x === START.x && block.z === START.z + 9)).toBe(true);
	}, 60_000);

	test("a log whose walk the water guard ends is skipped as water and the next one is gathered; with none left it ends no-target", async () => {
		const wet = await simRun(new World([], { autoRespawnMs: null }), { crosshair: "world", visibleSurfaces: "world", heightGrid: "world", reads: ["crosshair", "visibleSurfaces", "heightGrid"] });

		try {
			const wetSdk = await wet.control();
			const puddle: GroveBlock = { name: "water", x: START.x, z: START.z + 3, height: 1, barrier: true };

			const place = async (grove: GroveBlock[]): Promise<void> => {
				Object.assign(wet.world, { screen: "game", feet: { x: START.x, y: 64, z: START.z }, grove });
				wet.world.aim(0, { yaw: 0, pitch: 0 });
				wet.world.items.clear();
				await Bun.sleep(150);
			};

			await place([puddle, at(0, 6), at(-7, 0)]);
			const skipped = await afterOf(await wetSdk.bot.gather("oak_log", { count: 1 }));

			expect(skipped.endedBy).toBe("done");
			expect(skipped.got).toBe(1);
			expect(skipped.tried).toBe(2);
			expect(skipped.skipped).toMatchObject([{ reason: "water" }]);
			expect(wet.world.grove?.some((block) => block.name === "oak_log" && block.x === START.x)).toBe(true);

			await place([puddle, at(0, 6)]);
			const none = await afterOf(await wetSdk.bot.gather("oak_log", { count: 1 }));

			expect(none.endedBy).toBe("no-target");
			expect(none.got).toBe(0);
			expect(none.skipped).toMatchObject([{ reason: "water" }]);
			expect(wet.sim.heldKeys).toEqual([]);
		} finally {
			await wet.stop();
		}
	}, 90_000);

	test("a trunk taller than the view is mined from its foot: the pitch is searched until a log is in reach", async () => {
		await fresh([at(0, 4, 4)]);
		const after = await afterOf(await sdk.bot.gather("oak_log", { count: 2 }));

		expect(after.endedBy).toBe("done");
		expect(after.got).toBe(2);
		expect(run.world.grove?.[0]?.broken?.length).toBe(2);
	}, 40_000);

	test("gather equips the best axe it holds before it mines, and mines with the hand when it holds none", async () => {
		await fresh([at(0, 4)], (world) => {
			world.items.set("hotbar:1", { name: "stone_axe", count: 1 });
			world.items.set("hotbar:2", { name: "wooden_axe", count: 1 });
		});
		const after = await afterOf(await sdk.bot.gather("oak_log"));

		expect(after.endedBy).toBe("done");
		expect(run.world.selected).toBe(1);
		await fresh([at(0, 4)]);
		expect((await afterOf(await sdk.bot.gather("oak_log"))).got).toBe(1);
		expect(run.world.selected).toBe(0);
	}, 40_000);

	test("a block that needs a pickaxe is refused with NoItem naming the least one that harvests it, and nothing is sent", async () => {
		await fresh([]);
		const applied = run.sim.applied.length;

		expect(await sdk.bot.gather("iron_ore")).toMatchObject({ status: "error", error: { kind: "NoItem", item: "stone_pickaxe", code: "missing_item" } });
		expect(await sdk.bot.gather("diamond_ore")).toMatchObject({ status: "error", error: { kind: "NoItem", item: "iron_pickaxe" } });
		expect(run.sim.applied.length).toBe(applied);
	}, 10_000);

	test("a call that is wrong is refused: the id, count, maxMs and signal are checked", async () => {
		await fresh([]);
		// SAFETY: agent code is untyped at run time: the call is made with arguments of any type, which is what the check is for.
		const refused = async (...given: unknown[]) => failureOf(await (sdk.bot.gather as (...args: unknown[]) => Promise<BotOutcome<unknown>>)(...given));

		expect(await refused("Oak Log")).toMatchObject({ kind: "BadArgument", field: "id" });
		expect(await refused(3)).toMatchObject({ kind: "BadArgument", field: "id" });
		expect(await refused("oak_log", { count: 0 })).toMatchObject({ kind: "BadArgument", field: "count" });
		expect(await refused("oak_log", { maxMs: 0.5 })).toMatchObject({ kind: "BadArgument", field: "maxMs" });
		expect(await refused("oak_log", { signal: "stop" })).toMatchObject({ kind: "BadArgument", field: "signal" });
		expect(await refused("oak_log", { depth: 3 })).toMatchObject({ kind: "BadArgument", field: "depth" });
	}, 10_000);

	test("gather ends at maxMs, and at a condition", async () => {
		await fresh([at(0, 30)]);
		const limited = await afterOf(await sdk.bot.gather("oak_log", { maxMs: 1500 }));

		expect(limited.endedBy).toBe("limit");
		expect(run.sim.heldKeys).toEqual([]);
		await fresh([at(0, 30)]);
		const until = await afterOf(await sdk.bot.gather("oak_log", { until: ({ changed }) => changed.inventory.length > 0 || (run.world.feet.z > START.z + 2 && changed.crosshair === undefined) }));

		expect(until.endedBy).toBe("until");
	}, 40_000);

	test("a guard ends gather: the damage that comes while it walks", async () => {
		await fresh([at(0, 30)]);
		setTimeout(() => void (run.world.health = 14), 1200);
		const after = await afterOf(await sdk.bot.gather("oak_log"));

		expect(after.endedBy).toBe("damage");
		expect(run.sim.heldKeys).toEqual([]);
	}, 30_000);

	test("a step called with a signal that is already aborted sends nothing and fails Aborted", async () => {
		await fresh([at(0, 6)], (world) => {
			world.items.set("hotbar:1", { name: "stone_axe", count: 1 });
		});
		const signal = AbortSignal.abort();
		const applied = run.sim.applied.length;

		for (const stepped of [
			await sdk.bot.gather("oak_log", { signal }),
			await sdk.bot.walk({ forward: 1, maxMs: 1000, signal }),
			await sdk.bot.hold("attack", { maxMs: 1000, signal }),
			await sdk.bot.mine({ signal }),
			await sdk.bot.eat("bread", { signal }),
			await sdk.bot.equip("stone_axe", { signal }),
			await sdk.bot.craft({ grid: [["oak_log"]], signal }),
		])
			expect(stepped).toMatchObject({ status: "error", error: { kind: "Aborted", code: "aborted" } });
		expect(run.sim.applied.length).toBe(applied);
	}, 20_000);

	test("an abort ends a held step at once: its keys are released within a moment and it says cancelled, whether it walks, holds or mines", async () => {
		await fresh([at(0, 40), at(3, 1.5)], (world) => {
			world.items.set("hotbar:3", { name: "bread", count: 2 });
			world.hunger = 10;
		});

		const cases: [string, (signal: AbortSignal) => Promise<BotOutcome<StepResult>>][] = [
			["walk", (signal) => sdk.bot.walk({ forward: -1, maxMs: 20_000, signal })],
			["hold use", (signal) => sdk.bot.hold("use", { maxMs: 20_000, signal })],
			["hold keys", (signal) => sdk.bot.hold({ forward: 1, gait: "sprint" }, { maxMs: 20_000, signal })],
		];

		for (const [name, start] of cases) {
			const controller = new AbortController();
			const pending = start(controller.signal);

			await Bun.sleep(400);
			const abortedAt = performance.now();

			controller.abort();
			const after = await afterOf(await pending);

			expect(after.endedBy, name).toBe("cancelled");
			expect(performance.now() - abortedAt, name).toBeLessThan(1500);
			expect(run.sim.heldKeys, name).toEqual([]);
		}
	}, 40_000);

	test("an abort ends mine and eat the same way, and a pickup wait that is cut short says cancelled too", async () => {
		await fresh([at(0, 1.6, 3)], (world) => {
			world.items.set("hotbar:3", { name: "bread", count: 2 });
			world.hunger = 10;
		});
		const mining = new AbortController();
		const mine = sdk.bot.mine({ signal: mining.signal });

		await Bun.sleep(500);
		mining.abort();
		expect((await afterOf(await mine)).endedBy).toBe("cancelled");
		expect(run.sim.heldKeys).toEqual([]);
		const eating = new AbortController();
		const eat = sdk.bot.eat("bread", { signal: eating.signal });

		await Bun.sleep(700);
		eating.abort();
		expect((await afterOf(await eat)).endedBy).toBe("cancelled");
		expect(run.sim.heldKeys).toEqual([]);
	}, 30_000);

	test("gather ends cancelled on an abort with what it got so far, and the keys up", async () => {
		await fresh([at(0, 4), at(0, 35)]);
		const controller = new AbortController();
		const pending = sdk.bot.gather("oak_log", { count: 5, signal: controller.signal });

		setTimeout(() => controller.abort(), 4500);
		const after = await afterOf(await pending);

		expect(after.endedBy).toBe("cancelled");
		expect(after.got).toBeLessThanOrEqual(1);
		expect(run.sim.heldKeys).toEqual([]);
	}, 30_000);

	test("events.signal aborts on a matching event with that event as the reason, composes with AbortSignal.any and ends a gather: gather logs until a teammate says stop", async () => {
		await fresh([at(0, 35)]);
		const stop = sdk.core.events.signal(["chat"], (event) => event.text === "stop");
		const hurt = sdk.core.events.signal(["hurt"]);
		const signal = AbortSignal.any([stop, hurt, AbortSignal.timeout(25_000)]);
		const pending = sdk.bot.gather("oak_log", { count: 4, signal });

		await Bun.sleep(600);
		run.sim.chat.arrive("Alex", "hello");
		await Bun.sleep(800);
		expect(signal.aborted).toBe(false);
		run.sim.chat.arrive("Alex", "stop");
		const after = await afterOf(await pending);

		expect(after.endedBy).toBe("cancelled");
		expect(signal.aborted).toBe(true);
		expect(stop.reason).toMatchObject({ kind: "chat", sender: "Alex", text: "stop" });
		expect(hurt.aborted).toBe(false);
		expect(run.sim.heldKeys).toEqual([]);
	}, 40_000);
});
