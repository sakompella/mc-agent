import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { changesBetween, type Seen } from "../../mcsdk/src/changes.ts";
import type { After, Mcsdk } from "../../mcsdk/src/public.ts";
import { World } from "./sim/world.ts";
import { type SimRun, simRun } from "./support.ts";

const afterOf = async (acted: Awaited<ReturnType<Mcsdk["bot"]["look"]>>): Promise<After> => (await acted.unwrap("the action").after).unwrap("its after");

/** The newest frame as `changesBetween` compares it. */
const seen = async (sdk: Mcsdk): Promise<Seen> => {
	const { png: _png, ...observation } = (await sdk.core.observe({ reads: ["crosshair"] })).unwrap("observe");

	return observation;
};

describe("bot actions say what a player sees happen, against the game simulator", () => {
	let run: SimRun;

	beforeAll(async () => {
		run = await simRun(new World(), { crosshair: "world", reads: ["crosshair"] });
	});

	afterAll(async () => {
		await run.stop();
	});

	test("a mined log shows in after: one more Oak Log in the hotbar, and the crosshair from the log to nothing", async () => {
		const sdk = await run.control();

		run.world.screen = "game";
		run.world.distance = 1;
		await Bun.sleep(120);
		const after = await afterOf(await sdk.bot.interact({ hold: "attack", durationMs: 1800 }));

		expect(after.changed.hotbar).toEqual([{ slot: 0, item: "Oak Log", from: run.world.wood - 1, to: run.world.wood }]);
		expect(after.changed.inventory).toEqual([
			{ group: "hotbar", index: 0, from: run.world.wood === 1 ? null : { name: "Oak Log", count: run.world.wood - 1 }, to: { name: "Oak Log", count: run.world.wood } },
		]);
		expect(after.changed.crosshair).toEqual({ from: { kind: "target", name: "Oak Log", blocks: 1, inReach: true }, to: { kind: "nothing" } });
		expect(after.state.hotbar?.slots[0]).toEqual({ name: "Oak Log", count: run.world.wood, durability: null });
		expect(after.state.crosshair).toEqual({ kind: "nothing" });
	}, 15_000);

	test("over a sequence of actions, each after's changed is the diff between the frames before and after it", async () => {
		const sdk = await run.control();
		const action = gs.sampledFrom(["look", "aim", "inventory", "close", "walk", "chop"] as const);

		await hegel.testAsync(
			async (tc) => {
				run.world.screen = "game";
				run.world.distance = 1;
				await Bun.sleep(120);

				for (const step of tc.draw(gs.arrays(action, { minSize: 1, maxSize: 4 }))) {
					const acted = {
						look: () => sdk.bot.look({ yaw: 20, pitch: 5 }),
						aim: () => sdk.bot.aim({ yaw: 0, pitch: 0 }),
						inventory: () => sdk.bot.interact({ key: "inventory" }),
						close: () => sdk.bot.interact({ key: "close-screen" }),
						walk: () => sdk.bot.move({ forward: 1, strafe: 0, durationMs: 150 }),
						chop: () => sdk.bot.interact({ hold: "attack", durationMs: 1700 }),
					}[step];

					const before = await seen(sdk);
					const after = await afterOf(await acted());

					expect(after.changed).toEqual(changesBetween(before, await seen(sdk)));
				}
			},
			{ testCases: 5 },
		);
	}, 90_000);

	test("a bot action and its after take at most two observations' waits more than the core action", async () => {
		const sdk = await run.control();
		const median = (ms: number[]): number => ms.toSorted((a, b) => a - b)[Math.floor(ms.length / 2)] ?? Number.NaN;

		const timed = async (act: () => Promise<void>): Promise<number> => {
			const start = performance.now();

			await act();

			return performance.now() - start;
		};

		const core: number[] = [];
		const bot: number[] = [];

		for (let i = 0; i < 7; i++) {
			core.push(await timed(async () => void (await sdk.core.look({ yaw: 5, pitch: 0 }))));
			bot.push(await timed(async () => void (await (await sdk.bot.look({ yaw: -5, pitch: 0 })).unwrap().after)));
		}

		expect(median(bot) - median(core)).toBeLessThan(1000);
	}, 30_000);

	test("an action whose observation before it fails is not sent", async () => {
		const sdk = await run.control();
		const applied = run.sim.applied.length;

		run.sim.faults.stallMode = "503";
		run.sim.faults.stallFramesUntil = Number.POSITIVE_INFINITY;
		const acted = await sdk.bot.look({ yaw: 10, pitch: 0 });

		run.sim.faults.stallMode = "none";
		expect(acted.isErr()).toBe(true);
		expect(run.sim.applied.length).toBe(applied);
	});
});
