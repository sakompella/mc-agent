import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Game } from "../src/game.ts";
import { fence } from "../src/bridge/ids.ts";
import type { Displacement, MoveArgs } from "../../mcsdk/src/public.ts";
import { GameSim } from "./sim/game-sim.ts";
import { VirtualClock } from "./sim/virtual-clock.ts";
import { World } from "./sim/world.ts";
import { simRun } from "./support.ts";

const started = async () => {
	const clock = new VirtualClock(0);
	const world = new World();
	const sim = new GameSim({ clock, world });
	void sim.start();
	await clock.advance(200);
	const game = new Game(sim, clock);
	(await clock.until(game.start())).unwrap();

	return { clock, world, sim, game };
};

/** The simulator's client tick: a hold's keys go up at the first tick on or after its end. */
const TICK_MS = 50;

/** What a player at rest by the mod's rule, under 0.01 blocks a tick, still slides: under 0.012 blocks, in no displacement. */
const RESIDUAL_SLIDE = 0.012;

const axis = gs.sampledFrom([-1, 0, 1] as const);

const moveArgs = (tc: hegel.TestCase, minMs: number, maxMs: number): MoveArgs => ({
	forward: tc.draw(axis),
	strafe: tc.draw(axis),
	durationMs: tc.draw(gs.integers({ minValue: minMs, maxValue: maxMs })),
});

test("property: awaited moves sent one after another keep the keys down from the first to the last, with no tick between them where they are up, for as long as their durations add up to", () =>
	hegel.testAsync(
		async (tc) => {
			const { clock, sim, game } = await started();
			const moves = tc.draw(gs.integers({ minValue: 2, maxValue: 5 }));
			const forward = { forward: 1, strafe: 0 } as const;

			let durations = 0;

			for (let i = 0; i < moves; i++) {
				const durationMs = tc.draw(gs.integers({ minValue: 100, maxValue: 600 }));
				const moved = await clock.until(game.move("t", fence(1), { ...forward, durationMs }));

				durations += durationMs;
				expect(moved.ok).toBe(true);
			}

			await clock.advance(200);
			const holds = sim.holds;

			for (const [i, hold] of holds.slice(1).entries()) expect(hold.from).toBe(holds[i]?.to ?? Number.NaN);
			expect(Math.abs((holds.at(-1)?.to ?? Number.NaN) - (holds[0]?.from ?? Number.NaN) - durations)).toBeLessThanOrEqual(TICK_MS);
			sim.stop();
		},
		{ testCases: 25 },
	));

test("property: the settled displacements of moves, awaited or replaced while they run, add up to where the feet went, to the tenths each one rounds to", () =>
	hegel.testAsync(
		async (tc) => {
			const { clock, world, sim, game } = await started();
			const from = world.feet;
			const settles: Promise<Displacement | undefined>[] = [];

			const settledOf = async (move: ReturnType<Game["move"]>): Promise<Displacement | undefined> => {
				const outcome = await move;

				if (!outcome.ok) throw new Error(outcome.error.kind);
				const settled = await game.settled(outcome.value.command);

				return settled.ok ? settled.value.moved : undefined;
			};

			const moves = tc.draw(gs.integers({ minValue: 1, maxValue: 5 }));

			for (let i = 0; i < moves; i++) {
				const move = game.move("t", fence(1), moveArgs(tc, 100, 800));
				settles.push(settledOf(move));

				if (tc.draw(gs.booleans())) await clock.until(move);
				else await clock.advance(tc.draw(gs.integers({ minValue: 100, maxValue: 800 })));
			}

			const moved = await clock.until(Promise.all(settles));
			await clock.advance(1500);
			const sum = (axis: keyof Displacement) => moved.reduce((total, m) => total + (m?.[axis] ?? Number.NaN), 0);
			const slack = 0.05 * moves + RESIDUAL_SLIDE;

			expect(Math.abs(sum("dx") - (world.feet.x - from.x))).toBeLessThanOrEqual(slack);
			expect(Math.abs(sum("dy") - (world.feet.y - from.y))).toBeLessThanOrEqual(slack);
			expect(Math.abs(sum("dz") - (world.feet.z - from.z))).toBeLessThanOrEqual(slack);
			sim.stop();
		},
		{ testCases: 25 },
	));

test("a replaced move settles when the move that replaced it starts, and the replacing move's displacement takes the rest of the slide", async () => {
	const { clock, world, sim, game } = await started();
	const from = world.feet;
	const first = game.move("t", fence(1), { forward: 1, strafe: 0, durationMs: 5000 });
	await clock.advance(1000);
	const second = game.move("t", fence(1), { forward: 0, strafe: 1, durationMs: 300 });
	const replaced = await clock.until(first);

	expect(replaced).toMatchObject({ ok: true, value: { ended: "replaced" } });

	if (!replaced.ok) throw new Error(replaced.error.kind);
	const settledAt = clock.now();
	const firstMoved = await clock.until(game.settled(replaced.value.command));
	expect(clock.now() - settledAt).toBeLessThan(150);
	const next = await clock.until(second);

	if (!next.ok) throw new Error(next.error.kind);
	const secondMoved = await clock.until(game.settled(next.value.command));
	const along = (outcome: typeof firstMoved, axis: keyof Displacement): number => (outcome.ok ? (outcome.value.moved?.[axis] ?? Number.NaN) : Number.NaN);

	expect(Math.abs(along(firstMoved, "dz") + along(secondMoved, "dz") - (world.feet.z - from.z))).toBeLessThanOrEqual(0.1 + RESIDUAL_SLIDE);
	expect(Math.abs(along(firstMoved, "dx") + along(secondMoved, "dx") - (world.feet.x - from.x))).toBeLessThanOrEqual(0.1 + RESIDUAL_SLIDE);
	sim.stop();
});

test("observe after an awaited move shows the keys released, and after its settled where the slide left the player", async () => {
	const { clock, world, sim, game } = await started();
	const moved = await clock.until(game.move("t", fence(1), { forward: 1, strafe: 0, durationMs: 400 }));

	if (!moved.ok) throw new Error(moved.error.kind);
	const released = await clock.until(game.observe());
	const releasedAt = sim.holds.at(-1)?.to ?? Number.NaN;
	expect(Date.parse(released?.capturedAt ?? "")).toBeGreaterThanOrEqual(releasedAt);

	await clock.until(game.settled(moved.value.command));
	const rest = await clock.until(game.observe());
	expect(rest?.inBlock).toEqual(world.inBlock());
	expect(rest?.inBlock).not.toEqual(released?.inBlock);
	sim.stop();
});

test("a move's result is no thenable, and a settled left unawaited when the broker goes away resolves to ClientGone without throwing", async () => {
	const run = await simRun();
	let rejections = 0;

	const onRejection = () => {
		rejections++;
	};

	process.on("unhandledRejection", onRejection);

	try {
		const sdk = await run.control();
		const moved = (await sdk.core.move({ forward: 1, strafe: 0, durationMs: 100 })).unwrap("move");

		expect("then" in moved).toBe(false);
		await run.stop();
		await Bun.sleep(300);
		expect(rejections).toBe(0);
		expect(await moved.settled).toMatchObject({ status: "error", error: { kind: "ClientGone" } });
	} finally {
		process.off("unhandledRejection", onRejection);
	}
});
