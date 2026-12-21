import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Game } from "../src/game.ts";
import { fence } from "../src/bridge/ids.ts";
import { GameSim } from "./sim/game-sim.ts";
import { VirtualClock } from "./sim/virtual-clock.ts";
import { World } from "./sim/world.ts";

test("observe right after a look answers a frame that shows the look, however many ticks the bridge takes to read a frame back, and waits no more once one does", () =>
	hegel.testAsync(
		async (tc) => {
			const readbackTicks = tc.draw(gs.integers({ minValue: 0, maxValue: 3 }));
			const yaw = tc.draw(gs.integers({ minValue: -170, maxValue: 170 }));
			const clock = new VirtualClock(0);
			const world = new World();
			const sim = new GameSim({ clock, world, readbackTicks });
			void sim.start();
			await clock.advance(200);
			const game = new Game(sim, clock);
			(await clock.until(game.start())).unwrap();

			await clock.until(game.look("t", fence(1), { yaw, pitch: 0 }));
			const seen = await clock.until(game.observe());
			expect(seen?.camera).toEqual(world.camera());

			const askedAt = clock.now();
			await clock.until(game.observe(), 60_000, 1);
			expect(clock.now() - askedAt).toBeLessThan(25);
			sim.stop();
		},
		{ testCases: 20 },
	));

test("observe right after an awaited move's settled answers a frame that shows where the move and its slide left the player, however many ticks the bridge takes to read a frame back", () =>
	hegel.testAsync(
		async (tc) => {
			const readbackTicks = tc.draw(gs.integers({ minValue: 0, maxValue: 3 }));
			const durationMs = tc.draw(gs.integers({ minValue: 200, maxValue: 1500 }));
			const clock = new VirtualClock(0);
			const world = new World();
			const sim = new GameSim({ clock, world, readbackTicks });
			void sim.start();
			await clock.advance(200);
			const game = new Game(sim, clock);
			(await clock.until(game.start())).unwrap();

			const moved = await clock.until(game.move("t", fence(1), { forward: 1, strafe: 0, gait: "walk", durationMs }));

			if (!moved.ok) throw new Error(moved.error.kind);
			await clock.until(game.settled(moved.value.command));
			const seen = await clock.until(game.observe());
			expect(seen?.inBlock).toEqual(world.inBlock());
			sim.stop();
		},
		{ testCases: 20 },
	));

test("observe without an image and state read every frame without one, the freshness waits included; a plain observe has its png", async () => {
	const clock = new VirtualClock(0);
	const sim = new GameSim({ clock, world: new World(), readbackTicks: 2 });
	void sim.start();
	await clock.advance(200);
	const game = new Game(sim, clock);
	(await clock.until(game.start())).unwrap();
	const asked = (): boolean[] => sim.pixelsAsked.splice(0);

	await clock.until(game.look("t", fence(1), { yaw: 30, pitch: 0 }));
	asked();
	expect((await clock.until(game.observe(["heightGrid"], false)))?.png).toBeUndefined();
	await clock.until(game.look("t", fence(1), { yaw: 30, pitch: 0 }));
	await clock.until(game.state(["heightGrid"]));
	expect(asked()).not.toContain(true);
	expect((await clock.until(game.observe()))?.png).toEqual(expect.any(String));
	sim.stop();
});
