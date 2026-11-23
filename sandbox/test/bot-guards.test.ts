import { describe, expect, test } from "bun:test";
import { hazardAhead } from "../../mcsdk/src/hazards.ts";
import type { After, BotOutcome, HeightGrid, Mcsdk, StepResult } from "../../mcsdk/src/public.ts";
import { World } from "./sim/world.ts";
import { type SimRun, simRun } from "./support.ts";

const afterOf = async <A extends After>(stepped: BotOutcome<StepResult<A>>): Promise<A> => (await stepped.unwrap("the step").after).unwrap("its after");

/** A grid of five ground cells ahead in every row, with `cells` put over them as `[row, rank, height, name]`. */
const gridWith = (cells: readonly [number, number, string | null, string?][], from?: 0): HeightGrid => {
	const ranks = from === 0 ? 6 : 5;
	const rows = Array.from({ length: 5 }, () => Array.from({ length: ranks }, (): string | null => "0"));
	const names = Array.from({ length: 5 }, () => Array.from({ length: ranks }, (): string | null => "grass_block"));

	for (const [row, rank, height, name] of cells) {
		(rows[row] ?? [])[rank] = height;
		(names[row] ?? [])[rank] = name ?? "grass_block";
	}

	return from === 0 ? { from, turn: "grid lined up with your view", rows, names } : { turn: "grid lined up with your view", rows, names };
};

const FORWARD = { forward: 1, strafe: 0 } as const;

describe("what the water and drop guards see in the height grid", () => {
	test("water in a cell of the centre row up to two blocks ahead is water; a farther cell, and flat ground, is nothing", () => {
		expect(hazardAhead(gridWith([[2, 0, null, "water"]]), FORWARD)).toBe("water");
		expect(hazardAhead(gridWith([[2, 1, null, "water"]]), FORWARD)).toBe("water");
		expect(hazardAhead(gridWith([[2, 2, null, "water"]]), FORWARD)).toBeNull();
		expect(hazardAhead(gridWith([]), FORWARD)).toBeNull();
		expect(hazardAhead(undefined, FORWARD)).toBeNull();
	});

	test("ground proved more than 3 blocks below the feet, up to three blocks ahead, is a drop, by an exact height or an upper bound, and ground 3 below, or bounds that prove nothing, is not", () => {
		expect(hazardAhead(gridWith([[2, 0, "-4"]]), FORWARD)).toBe("drop");
		expect(hazardAhead(gridWith([[2, 1, "<=-4?"]]), FORWARD)).toBe("drop");
		expect(hazardAhead(gridWith([[2, 1, "-6..-4.5?"]]), FORWARD)).toBe("drop");
		expect(hazardAhead(gridWith([[2, 2, "<=-5?"]]), FORWARD)).toBe("drop");
		expect(hazardAhead(gridWith([[2, 3, "<=-5?"]]), FORWARD)).toBeNull();
		expect(hazardAhead(gridWith([[2, 0, "-3"]]), FORWARD)).toBeNull();
		expect(hazardAhead(gridWith([[2, 0, "<=-3?"]]), FORWARD)).toBeNull();
		expect(
			hazardAhead(
				gridWith([
					[2, 0, ">=-9?"],
					[2, 1, "?"],
				]),
				FORWARD,
			),
		).toBeNull();
	});

	test("the nearest hazard comes first, and a grid with the own column counts its first cell as the block under the feet", () => {
		expect(
			hazardAhead(
				gridWith([
					[2, 0, "-6"],
					[2, 1, null, "water"],
				]),
				FORWARD,
			),
		).toBe("drop");
		expect(
			hazardAhead(
				gridWith([
					[2, 0, null, "water"],
					[2, 1, "-6"],
				]),
				FORWARD,
			),
		).toBe("water");
		expect(hazardAhead(gridWith([[2, 0, null, "water"]], 0), FORWARD)).toBe("water");
		expect(hazardAhead(gridWith([[2, 2, null, "water"]], 0), FORWARD)).toBe("water");
		expect(hazardAhead(gridWith([[2, 3, null, "water"]], 0), FORWARD)).toBeNull();
	});

	test("only a walk forward looks: a step back or sideways does not, and a forward strafe also looks at the row on its side", () => {
		const left = gridWith([[1, 0, null, "water"]]);
		const right = gridWith([[3, 1, "-5"]]);

		expect(hazardAhead(left, { forward: 1, strafe: -1 })).toBe("water");
		expect(hazardAhead(left, { forward: 1, strafe: 1 })).toBeNull();
		expect(hazardAhead(left, FORWARD)).toBeNull();
		expect(hazardAhead(right, { forward: 1, strafe: 1 })).toBe("drop");
		expect(hazardAhead(left, { forward: -1, strafe: 0 })).toBeNull();
		expect(hazardAhead(left, { forward: 0, strafe: -1 })).toBeNull();
	});
});

describe("walking toward water and drops against the game simulator", () => {
	const walk = async (grid: HeightGrid, call: (sdk: Mcsdk) => ReturnType<Mcsdk["bot"]["walk"]>): Promise<{ after: After & { endedBy: string }; keys: readonly string[] }> => {
		const run: SimRun = await simRun(new World([], { autoRespawnMs: null }), { reads: ["heightGrid"], heightGrid: grid });

		try {
			const sdk = await run.control();

			run.world.screen = "game";
			const after = await afterOf(await call(sdk));

			return { after, keys: run.sim.heldKeys };
		} finally {
			await run.stop();
		}
	};

	test("a walk forward ends `water` at once when the grid shows water ahead, `drop` for a drop, and with that guard off it runs to its limit", async () => {
		const water = gridWith([[2, 1, null, "water"]]);
		const drop = gridWith([[2, 0, "-5"]]);

		const stopped = await walk(water, (sdk) => sdk.bot.walk({ forward: 1, maxMs: 2000 }));
		const dropped = await walk(drop, (sdk) => sdk.bot.walk({ forward: 1, maxMs: 2000 }));
		const wading = await walk(water, (sdk) => sdk.bot.walk({ forward: 1, maxMs: 400, guards: { water: false } }));
		const stepping = await walk(drop, (sdk) => sdk.bot.walk({ forward: 1, maxMs: 400, guards: { drop: false } }));

		expect(stopped.after.endedBy).toBe("water");
		expect(stopped.keys).toEqual([]);
		expect(dropped.after.endedBy).toBe("drop");
		expect(wading.after.endedBy).toBe("limit");
		expect(stepping.after.endedBy).toBe("limit");
	}, 30_000);

	test("a hold of the forward key is guarded as a walk, and a walk back, or a hold of attack, is not", async () => {
		const water = gridWith([[2, 0, null, "water"]]);

		const held = await walk(water, (sdk) => sdk.bot.hold({ forward: 1 }, { maxMs: 2000 }));
		const back = await walk(water, (sdk) => sdk.bot.walk({ forward: -1, maxMs: 400 }));
		const attack = await walk(water, (sdk) => sdk.bot.hold("attack", { maxMs: 400 }));

		expect(held.after.endedBy).toBe("water");
		expect(back.after.endedBy).toBe("limit");
		expect(attack.after.endedBy).toBe("limit");
	}, 30_000);
});

describe("surface against the game simulator", () => {
	const surfacing = async (
		run: (world: World, sdk: Mcsdk, keysSeen: Set<string>) => Promise<After & { endedBy: string }>,
	): Promise<{ after: After & { endedBy: string }; keysSeen: Set<string>; pitch: number; keys: readonly string[] }> => {
		const sim: SimRun = await simRun(new World([], { autoRespawnMs: null }));

		try {
			const sdk = await sim.control();
			const keysSeen = new Set<string>();
			const watching = setInterval(() => sim.sim.heldKeys.forEach((key) => keysSeen.add(key)), 40);

			sim.world.screen = "game";

			try {
				const after = await run(sim.world, sdk, keysSeen);

				return { after, keysSeen, pitch: sim.world.camera().pitch, keys: sim.sim.heldKeys };
			} finally {
				clearInterval(watching);
			}
		} finally {
			await sim.stop();
		}
	};

	test("it looks straight up and holds jump alone while the air stays low, then ends `until` when no air is shown, with its keys up", async () => {
		const { after, keysSeen, pitch, keys } = await surfacing(async (world, sdk) => {
			world.air = 6;
			const stepped = sdk.bot.surface({ maxMs: 6000 });

			await Bun.sleep(600);
			world.air = null;

			return afterOf(await stepped);
		});

		expect(after.endedBy).toBe("until");
		expect(pitch).toBe(-90);
		expect(keysSeen.has("jump")).toBe(true);
		expect(keysSeen.has("forward")).toBe(false);
		expect(keys).toEqual([]);
	}, 20_000);

	test("rising air also ends it `until`; air that keeps falling does not end it, unless the air guard is turned on", async () => {
		const rising = await surfacing(async (world, sdk) => {
			world.air = 4;
			const stepped = sdk.bot.surface({ maxMs: 6000 });

			await Bun.sleep(500);
			world.air = 7;

			return afterOf(await stepped);
		});

		const falling = await surfacing(async (world, sdk) => {
			world.air = 8;
			const stepped = sdk.bot.surface({ maxMs: 1200 });

			await Bun.sleep(300);
			world.air = 5;

			return afterOf(await stepped);
		});

		const guarded = await surfacing(async (world, sdk) => {
			world.air = 8;
			const stepped = sdk.bot.surface({ maxMs: 3000, guards: { air: true } });

			await Bun.sleep(300);
			world.air = 5;

			return afterOf(await stepped);
		});

		expect(rising.after.endedBy).toBe("until");
		expect(falling.after.endedBy).toBe("limit");
		expect(guarded.after.endedBy).toBe("air");
	}, 30_000);

	test("with the air low for 2 s it holds forward too, and ends `limit` at maxMs; with no air shown at the start it ends `until` at once", async () => {
		const stuck = await surfacing(async (world, sdk) => {
			world.air = 3;

			return afterOf(await sdk.bot.surface({ maxMs: 3300 }));
		});

		const out = await surfacing(async (_world, sdk) => afterOf(await sdk.bot.surface({ maxMs: 3000 })));

		expect(stuck.after.endedBy).toBe("limit");
		expect(stuck.keysSeen.has("forward")).toBe(true);
		expect(out.after.endedBy).toBe("until");
		expect(out.keysSeen.has("forward")).toBe(false);
	}, 30_000);

	test("a maxMs that is not a positive whole number, or a field it does not have, is refused before anything is sent", async () => {
		const { after } = await surfacing(async (_world, sdk) => {
			const bad = await sdk.bot.surface({ maxMs: 0 });
			// SAFETY: agent code is untyped at run time; `until` is a field `surface` does not take, which is what the call is checked for.
			const extra = await sdk.bot.surface({ until: () => true } as never);

			expect(bad.isErr() && bad.error.code).toBe("bad_argument");
			expect(extra.isErr() && extra.error.code).toBe("bad_argument");

			return afterOf(await sdk.bot.surface({ maxMs: 100 }));
		});

		expect(after.endedBy).toBeDefined();
	}, 20_000);
});
