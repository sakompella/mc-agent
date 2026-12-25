import { describe, expect, test } from "bun:test";
import { changesBetween, type Seen } from "../../mcsdk/src/changes.ts";
import { hazardAhead } from "../../mcsdk/src/hazards.ts";
import type { After, HeightGrid, Mcsdk, Near, NearCell } from "../../mcsdk/src/public.ts";
import type { BotOutcome, StepResult } from "../../mcsdk/src/public-bot.ts";
import { fairState, stateText } from "../../mcsdk/src/state.ts";
import { guardBetween } from "../../mcsdk/src/steps.ts";
import { parseModScreen } from "../src/bridge/mod-screen.ts";
import { shownHud } from "../src/bridge/screen.ts";
import { World } from "./sim/world.ts";
import { type SimRun, simRun } from "./support.ts";

const afterOf = async <A extends After>(stepped: BotOutcome<StepResult<A>>): Promise<A> => (await stepped.unwrap("the step").after).unwrap("its after");

type Way = "forward" | "back" | "left" | "right";

const LEVEL: NearCell = { ground: "0" };

/** The near ground of flat dry ground, with `cells` put over it as `[way, rank, cell]`; rank 0 is the block under the feet and ignores the way. */
const nearWith = (cells: readonly [Way, 0 | 1 | 2 | 3, NearCell][]): Near => {
	const ways: Record<Way, NearCell[]> = { forward: [LEVEL, LEVEL, LEVEL], back: [LEVEL, LEVEL, LEVEL], left: [LEVEL, LEVEL, LEVEL], right: [LEVEL, LEVEL, LEVEL] };
	let here = LEVEL;

	for (const [way, rank, cell] of cells) {
		if (rank === 0) here = cell;
		else ways[way][rank - 1] = cell;
	}

	return { here, ...ways };
};

const gridOf = (near: Near): HeightGrid => ({ turn: "grid lined up with your view", rows: Array.from({ length: 5 }, () => ["?", "?", "?", "?", "?"]), near });

const FORWARD = { forward: 1, strafe: 0 } as const;

const WATER: NearCell = { ground: "-3", fluid: "water" };

const LAVA: NearCell = { ground: "-1", fluid: "lava" };

/** Lava around the feet, on whose floor they stand. */
const IN_LAVA: NearCell = { ground: "0", fluid: "lava" };

test("on a mount, which hides the hunger bar, the state still shows the player's health and air, and their falling still ends a step", () => {
	const riding = (hud: Record<string, number>): Seen => ({
		frame: "1:1",
		width: 854,
		height: 480,
		capturedAt: "",
		slots: [],
		hud: shownHud(parseModScreen({ screen: "world", hud }).unwrap("screen").hud),
	});

	const before = riding({ health: 12, air: 9 });

	expect(stateText(fairState(before))).toBe("health 12/20, armor 0, air 9/10, xp level 0");
	expect(guardBetween(before, riding({ health: 9, air: 9 }))).toBe("damage");
	expect(guardBetween(before, riding({ health: 12, air: 8 }))).toBe("air");
	expect(guardBetween(before, before)).toBeNull();
	expect(changesBetween(riding({ health: 12, hunger: 20 }), before)).toMatchObject({ air: { to: 9 } });
	expect(changesBetween(riding({ health: 12, hunger: 20 }), before).hunger).toBeUndefined();
});

describe("what the lava, water and drop guards see in the near ground", () => {
	test("lava or water in a cell up to three blocks ahead is a hazard; flat ground and no read are not", () => {
		expect(hazardAhead(nearWith([["forward", 1, LAVA]]), FORWARD)).toBe("lava");
		expect(hazardAhead(nearWith([["forward", 3, LAVA]]), FORWARD)).toBe("lava");
		expect(hazardAhead(nearWith([["forward", 1, WATER]]), FORWARD)).toBe("water");
		expect(hazardAhead(nearWith([["forward", 2, WATER]]), FORWARD)).toBe("water");
		expect(hazardAhead(nearWith([["forward", 3, WATER]]), FORWARD)).toBe("water");
		expect(hazardAhead(nearWith([]), FORWARD)).toBeNull();
		expect(hazardAhead(undefined, FORWARD)).toBeNull();
	});

	test("ground more than 3 blocks below the feet, up to three blocks ahead, is a drop, exact or as an upper bound, and ground 3 below, or a column beside the feet, is not", () => {
		expect(hazardAhead(nearWith([["forward", 1, { ground: "-4" }]]), FORWARD)).toBe("drop");
		expect(hazardAhead(nearWith([["forward", 3, { ground: "-7" }]]), FORWARD)).toBe("drop");
		expect(hazardAhead(nearWith([["forward", 2, { ground: "<=-8?" }]]), FORWARD)).toBe("drop");
		expect(hazardAhead(nearWith([["forward", 2, { ground: "-3.5" }]]), FORWARD)).toBe("drop");
		expect(hazardAhead(nearWith([["forward", 2, { ground: "-3" }]]), FORWARD)).toBeNull();
		expect(hazardAhead(nearWith([["forward", 2, { ground: "+2" }]]), FORWARD)).toBeNull();
		expect(hazardAhead(nearWith([["forward", 0, { ground: "-6" }]]), FORWARD)).toBeNull();
	});

	test("the block under the feet counts for lava and water, and the nearest hazard comes first", () => {
		expect(hazardAhead(nearWith([["forward", 0, LAVA]]), FORWARD)).toBe("lava");
		expect(
			hazardAhead(
				nearWith([
					["forward", 1, { ground: "-6" }],
					["forward", 2, WATER],
				]),
				FORWARD,
			),
		).toBe("drop");
		expect(
			hazardAhead(
				nearWith([
					["forward", 1, WATER],
					["forward", 2, { ground: "-6" }],
				]),
				FORWARD,
			),
		).toBe("water");
		expect(
			hazardAhead(
				nearWith([
					["forward", 2, LAVA],
					["left", 1, WATER],
				]),
				{ forward: 1, strafe: -1 },
			),
		).toBe("water");
	});

	test("a column with a fluid in it is that fluid's hazard, not a drop, however deep its floor is", () => {
		expect(hazardAhead(nearWith([["forward", 2, { ground: "-9", fluid: "water" }]]), FORWARD)).toBe("water");
		expect(hazardAhead(nearWith([["forward", 1, { ground: "-9", fluid: "lava" }]]), FORWARD)).toBe("lava");
		expect(
			hazardAhead(
				nearWith([
					["forward", 0, WATER],
					["forward", 2, { ground: "-9", fluid: "water" }],
				]),
				FORWARD,
			),
		).toBeNull();
	});

	test("feet already in water: water ahead is no hazard, lava and a drop still are", () => {
		const wading: [Way, 0, NearCell] = ["forward", 0, WATER];

		expect(hazardAhead(nearWith([wading, ["forward", 1, WATER]]), FORWARD)).toBeNull();
		expect(hazardAhead(nearWith([wading, ["forward", 2, LAVA]]), FORWARD)).toBe("lava");
		expect(hazardAhead(nearWith([wading, ["forward", 2, { ground: "-9" }]]), FORWARD)).toBe("drop");
	});

	test("feet that were in lava before the step can walk out of it: only lava ahead ends the walk, while feet that come into lava or over it end it at once", () => {
		const burning = nearWith([["forward", 0, IN_LAVA]]);

		expect(hazardAhead(burning, FORWARD, burning)).toBeNull();
		expect(hazardAhead(burning, FORWARD, nearWith([]))).toBe("lava");
		expect(
			hazardAhead(
				nearWith([
					["forward", 0, IN_LAVA],
					["forward", 1, LAVA],
				]),
				FORWARD,
				burning,
			),
		).toBe("lava");

		const over = nearWith([["forward", 0, LAVA]]);

		expect(hazardAhead(over, FORWARD, over)).toBe("lava");
	});

	test("a step looks along each way a held move key walks, a diagonal along both, and a step that holds none looks nowhere", () => {
		const near = nearWith([
			["back", 1, WATER],
			["left", 2, LAVA],
			["right", 1, { ground: "-5" }],
		]);

		expect(hazardAhead(near, FORWARD)).toBeNull();
		expect(hazardAhead(near, { forward: -1, strafe: 0 })).toBe("water");
		expect(hazardAhead(near, { forward: 0, strafe: -1 })).toBe("lava");
		expect(hazardAhead(near, { forward: 0, strafe: 1 })).toBe("drop");
		expect(hazardAhead(near, { forward: 1, strafe: 1 })).toBe("drop");
		expect(hazardAhead(near, { forward: -1, strafe: -1 })).toBe("water");
		expect(hazardAhead(near, { forward: 0, strafe: 0 })).toBeNull();
		expect(hazardAhead(near, {})).toBeNull();
	});
});

describe("walking toward lava, water and drops against the game simulator", () => {
	const walk = async (near: Near, call: (sdk: Mcsdk) => ReturnType<Mcsdk["bot"]["walk"]>): Promise<{ after: After & { endedBy: string }; keys: readonly string[] }> => {
		const run: SimRun = await simRun(new World([], { autoRespawnMs: null }), { reads: ["heightGrid"], heightGrid: gridOf(near) });

		try {
			const sdk = await run.control();

			run.world.screen = "game";
			const after = await afterOf(await call(sdk));

			return { after, keys: run.sim.heldKeys };
		} finally {
			await run.stop();
		}
	};

	test("a walk forward ends `lava`, `water` or `drop` at once when the near ground shows it ahead, and with that guard off it runs to its limit", async () => {
		const water = nearWith([["forward", 2, WATER]]);
		const lava = nearWith([["forward", 3, LAVA]]);
		const drop = nearWith([["forward", 1, { ground: "-5" }]]);

		const stopped = await walk(water, (sdk) => sdk.bot.walk({ forward: 1, maxMs: 2000 }));
		const burning = await walk(lava, (sdk) => sdk.bot.walk({ forward: 1, maxMs: 2000 }));
		const dropped = await walk(drop, (sdk) => sdk.bot.walk({ forward: 1, maxMs: 2000 }));
		const wading = await walk(water, (sdk) => sdk.bot.walk({ forward: 1, maxMs: 400, guards: { water: false } }));
		const wandering = await walk(lava, (sdk) => sdk.bot.walk({ forward: 1, maxMs: 400, guards: { lava: false } }));
		const stepping = await walk(drop, (sdk) => sdk.bot.walk({ forward: 1, maxMs: 400, guards: { drop: false } }));

		expect(stopped.after.endedBy).toBe("water");
		expect(stopped.keys).toEqual([]);
		expect(burning.after.endedBy).toBe("lava");
		expect(dropped.after.endedBy).toBe("drop");
		expect(wading.after.endedBy).toBe("limit");
		expect(wandering.after.endedBy).toBe("limit");
		expect(stepping.after.endedBy).toBe("limit");
	}, 60_000);

	test("a walk that starts in lava with dry ground ahead runs to its limit, and one that starts on an edge over lava ends at once", async () => {
		const inLava = await walk(nearWith([["forward", 0, IN_LAVA]]), (sdk) => sdk.bot.walk({ forward: 1, maxMs: 400 }));
		const overLava = await walk(nearWith([["forward", 0, LAVA]]), (sdk) => sdk.bot.walk({ forward: 1, maxMs: 2000 }));

		expect(inLava.after.endedBy).toBe("limit");
		expect(overLava.after.endedBy).toBe("lava");
	}, 60_000);

	test("a hold of the forward key is guarded as a walk, a walk back looks behind, and a hold of attack looks nowhere", async () => {
		const ahead = nearWith([["forward", 1, WATER]]);
		const behind = nearWith([["back", 1, WATER]]);

		const held = await walk(ahead, (sdk) => sdk.bot.hold({ forward: 1 }, { maxMs: 2000 }));
		const back = await walk(ahead, (sdk) => sdk.bot.walk({ forward: -1, maxMs: 400 }));
		const backwards = await walk(behind, (sdk) => sdk.bot.walk({ forward: -1, maxMs: 2000 }));
		const attack = await walk(ahead, (sdk) => sdk.bot.hold("attack", { maxMs: 400 }));

		expect(held.after.endedBy).toBe("water");
		expect(back.after.endedBy).toBe("limit");
		expect(backwards.after.endedBy).toBe("water");
		expect(attack.after.endedBy).toBe("limit");
	}, 60_000);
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

	test("rising air also ends it `until`; air and health that keep falling, as drowning makes them, do not end it, unless the air guard is turned on", async () => {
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
			world.health = 18;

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
