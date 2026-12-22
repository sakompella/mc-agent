import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Result } from "better-result";
import { Value } from "typebox/value";
import { systemClock } from "../src/bridge/clock.ts";
import { fence } from "../src/bridge/ids.ts";
import type { BridgeFrame } from "../src/bridge/port.ts";
import { GameSim } from "./sim/game-sim.ts";
import { World } from "./sim/world.ts";
import { connect } from "../../mcsdk/src/client.ts";
import type { Mcsdk, Observation } from "../../mcsdk/src/public.ts";
import { Game } from "../src/game.ts";
import { guiClick } from "../src/interact.ts";
import { ActionOutcomeSchema } from "../src/protocol.ts";
import { asWire, type SimRun, simRun } from "./support.ts";

const seen = async (sdk: Mcsdk): Promise<Observation> => {
	const observed = await sdk.core.observe();

	if (observed.isErr()) throw new Error(`observe failed: ${observed.error.kind}`);

	return observed.value;
};

describe("interact and gui.click through the broker, against the game simulator", () => {
	let run: SimRun;

	beforeAll(async () => {
		run = await simRun();
	});

	afterAll(async () => {
		await run.stop();
	});

	const inGame = async (sdk: Mcsdk): Promise<void> => {
		run.world.screen = "game";
		await Bun.sleep(120);
		expect((await seen(sdk)).screen?.kind).toBe("game");
	};

	test("the inventory key opens the player's menu: a new screen id, its slots by group, nothing carried; close-screen closes it", async () => {
		const sdk = await run.control();

		await inGame(sdk);
		const before = await seen(sdk);

		expect(before.slots).toEqual([]);
		expect(await sdk.core.interact({ key: "inventory" })).toMatchObject({ status: "ok", value: { command: expect.any(String) } });
		await Bun.sleep(120);
		const open = await seen(sdk);
		const count = (group: string) => open.slots.filter((slot) => slot.group === group).length;

		expect(open.screen).toEqual({ id: expect.any(Number), kind: "inventory", title: "Inventory" });
		expect(open.screen?.id).not.toBe(before.screen?.id);
		expect([count("result"), count("crafting"), count("armor"), count("inventory"), count("hotbar"), count("offhand")]).toEqual([1, 4, 4, 27, 9, 1]);
		expect(open.carried).toBeUndefined();
		expect(await sdk.core.interact({ key: "close-screen" })).toMatchObject({ status: "ok" });
		await Bun.sleep(120);
		expect((await seen(sdk)).screen?.kind).toBe("game");
		expect(run.world.taps.slice(-2)).toEqual(["inventory", "close_screen"]);
	});

	test("a click of a button and the other keys are one tap each", async () => {
		const sdk = await run.control();

		for (const input of [{ click: "attack" }, { click: "use" }, { key: "drop" }, { key: "hotbar-3" }] as const) expect(await sdk.core.interact(input)).toMatchObject({ status: "ok" });
		expect(run.world.taps.slice(-4)).toEqual(["attack", "use", "drop", "hotbar-3"]);
	});

	test("a held attack longer than a lease is renewed by the broker until its duration ends, then let go", async () => {
		const sdk = await run.control();
		const holdsBefore = run.sim.holds.length;
		const held = sdk.core.interact({ hold: "attack", durationMs: 900 });

		await Bun.sleep(600);
		expect(run.sim.heldKeys).toEqual(["attack"]);
		expect(await held).toMatchObject({ status: "ok", value: { ended: "duration" } });
		await Bun.sleep(100);
		expect(run.sim.heldKeys).toEqual([]);
		expect(run.sim.holds.length - holdsBefore).toBeGreaterThan(2);
	});

	test("a held button replaces a running move, and a newer move replaces the held button", async () => {
		const sdk = await run.control();
		const moving = sdk.core.move({ forward: 1, strafe: 0, durationMs: 5000 });

		await Bun.sleep(300);
		const using = sdk.core.interact({ hold: "use", durationMs: 5000 });

		expect(await moving).toMatchObject({ status: "ok", value: { ended: "replaced" } });
		await Bun.sleep(300);
		expect(run.sim.heldKeys).toEqual(["use"]);
		const back = sdk.core.move({ forward: -1, strafe: 0, durationMs: 200 });

		expect(await using).toMatchObject({ status: "ok", value: { ended: "replaced" } });
		expect(await back).toMatchObject({ status: "ok", value: { ended: "duration" } });
	});

	test("a slot is clicked by its group and index, on the menu index the screen gives it, with the button and shift; a point is clicked as given", async () => {
		const sdk = await run.control();

		run.world.screen = "inventory";
		await Bun.sleep(120);
		const { screen } = await seen(sdk);
		const id = screen?.id ?? 0;

		expect(await sdk.core.gui.click({ target: { group: "crafting", index: 0 }, screen: id })).toMatchObject({ status: "ok" });
		expect(await sdk.core.gui.click({ target: { group: "hotbar", index: 0 }, button: "right", shift: true, screen: id })).toMatchObject({ status: "ok" });
		expect(await sdk.core.gui.click({ target: { group: "result", index: 0 }, screen: id })).toMatchObject({ status: "ok" });
		expect(await sdk.core.gui.click({ target: { x: 0.25, y: 0.75 }, screen: id })).toMatchObject({ status: "ok" });
		expect(run.world.clicks.slice(-4)).toEqual([
			{ kind: "click", at: { slot: 1 }, button: "left", modifier: "none", screen: id },
			{ kind: "click", at: { slot: 36 }, button: "right", modifier: "shift", screen: id },
			{ kind: "click", at: { slot: 0 }, button: "left", modifier: "none", screen: id },
			{ kind: "click", at: { x: 0.25, y: 0.75 }, button: "left", modifier: "none", screen: id },
		]);
		expect(await sdk.core.gui.click({ target: { group: "container", index: 0 }, screen: id })).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "target" } });
		await inGame(sdk);
	});

	test("the death screen takes no click: ScreenNotClickable, and nothing reaches the screen", async () => {
		const sdk = await run.control();

		run.world.screen = "death";
		await Bun.sleep(120);
		const { screen } = await seen(sdk);
		const id = screen?.id ?? 0;
		const clicks = run.world.clicks.length;

		expect(await sdk.core.gui.click({ target: { x: 0.5, y: 0.59 }, screen: id })).toEqual(Result.err({ kind: "ScreenNotClickable", phase: "application" }));
		expect(await sdk.core.gui.click({ target: { x: 0.5, y: 0.7 }, screen: id })).toEqual(Result.err({ kind: "ScreenNotClickable", phase: "application" }));
		expect(run.world.clicks.length).toBe(clicks);
	});

	test("a click on a screen that is gone is StaleScreen and reaches no screen", async () => {
		const sdk = await run.control();

		run.world.screen = "inventory";
		await Bun.sleep(120);
		const { screen } = await seen(sdk);
		const clicks = run.world.clicks.length;

		await sdk.core.interact({ key: "close-screen" });
		await Bun.sleep(120);
		expect(await sdk.core.gui.click({ target: { group: "hotbar", index: 0 }, screen: screen?.id ?? 0 })).toEqual(Result.err({ kind: "StaleScreen", phase: "application" }));
		expect(run.world.clicks.length).toBe(clicks);
	});

	test("property: however soon the screen changes after a click is sent, the click is applied only on the screen it named, and is StaleScreen otherwise", async () => {
		const sdk = await run.control();

		await hegel.testAsync(
			async (tc) => {
				const delayMs = tc.draw(gs.integers({ minValue: 0, maxValue: 120 }));

				run.world.screen = "inventory";
				await Bun.sleep(120);
				const id = (await seen(sdk)).screen?.id ?? 0;
				const clicked = sdk.core.gui.click({ target: { group: "hotbar", index: 1 }, screen: id });

				await Bun.sleep(delayMs);
				run.world.screen = "game";
				const result = await clicked;
				const landed = run.world.clicks.at(-1);

				if (result.isOk()) expect(landed?.screen).toBe(id);
				else expect(result.error).toEqual({ kind: "StaleScreen", phase: "application" });
			},
			{ testCases: 15 },
		);
	}, 60_000);

	test("bad arguments are BadArgument, and an execution without control gets NoControl", async () => {
		const older = connect(run.layout.socket);
		const sdk = await run.control();

		expect(await sdk.core.interact({ hold: "attack", durationMs: 0 })).toMatchObject({ status: "error", error: { kind: "BadArgument", field: expect.stringMatching(/^input/) } });
		// @ts-expect-error a key outside the closed set
		expect(await sdk.core.interact({ key: "sprint" })).toMatchObject({ status: "error", error: { kind: "BadArgument" } });
		expect(await sdk.core.gui.click({ target: { x: 1.5, y: 0 }, screen: 1 })).toMatchObject({ status: "error", error: { kind: "BadArgument", field: expect.stringMatching(/^target/) } });
		expect(await older.core.interact({ key: "inventory" })).toEqual(
			Result.err({ kind: "NoControl", phase: "ownership", message: expect.stringMatching(/Each process.*takeControl.*ends when the process ends/) }),
		);
		expect(await older.core.gui.click({ target: { x: 0.5, y: 0.5 }, screen: 1 })).toEqual(
			Result.err({ kind: "NoControl", phase: "ownership", message: expect.stringMatching(/Each process.*takeControl.*ends when the process ends/) }),
		);
	});

	test("property: whatever interactions and clicks a program sends at once, every result fits its closed schema", async () => {
		const button = gs.sampledFrom<"attack" | "use">(["attack", "use"]);

		await hegel.testAsync(
			async (tc) => {
				// Each case is a program of its own, so failed outcomes of earlier cases do not add up to one execution's refusal limit.
				const sdk = await run.control();
				const screen = (await seen(sdk)).screen?.id ?? 1;

				const calls = tc.draw(
					gs.arrays(
						gs.oneOf(
							button.map((click) => () => sdk.core.interact({ click })),
							gs.tuples(button, gs.integers({ minValue: 1, maxValue: 300 })).map(
								([hold, durationMs]) =>
									() =>
										sdk.core.interact({ hold, durationMs }),
							),
							gs.sampledFrom(["inventory", "close-screen", "drop", "hotbar-9"] as const).map((key) => () => sdk.core.interact({ key })),
							gs.tuples(gs.floats({ minValue: 0, maxValue: 1 }), gs.floats({ minValue: 0, maxValue: 1 }), gs.booleans()).map(
								([x, y, shift]) =>
									() =>
										sdk.core.gui.click({ target: { x, y }, shift, screen }),
							),
							gs.integers({ minValue: 0, maxValue: 8 }).map((index) => () => sdk.core.gui.click({ target: { group: "hotbar", index }, screen })),
						),
						{ minSize: 1, maxSize: 4 },
					),
				);

				for (const result of await Promise.all(calls.map((call) => call()))) expect(Value.Check(ActionOutcomeSchema, asWire(result))).toBe(true);
			},
			{ testCases: 15 },
		);
		await inGame(await run.control());
	}, 60_000);

	test("an interaction is one game-action trace line holding its input and its receipt", async () => {
		const sdk = await run.control();

		const { command } = (await sdk.core.interact({ key: "hotbar-2" })).unwrap("interact");
		const traced = () => run.lines().find((l) => l.kind === "game-action" && l.attrs.command === command);

		for (const deadline = Date.now() + 3000; traced() === undefined && Date.now() < deadline;) await Bun.sleep(10);
		const line = traced();

		expect(line).toMatchObject({ name: "interact", status: "ok", attrs: { input: { key: "hotbar-2" }, command: expect.any(String) } });
	});
});

/** A simulator that answers its next frame fetches with the frames queued in `answers`, then with its newest frame again. */
class QueuedFrames extends GameSim {
	readonly answers: BridgeFrame[] = [];

	override async newestFrame(): ReturnType<GameSim["newestFrame"]> {
		const queued = this.answers.shift();

		return queued === undefined ? super.newestFrame() : Result.ok(queued);
	}
}

test("a click chosen on a screen goes to that screen, though an observation of a newer screen lands before it is sent", async () => {
	const world = new World();
	const sim = new QueuedFrames({ clock: systemClock, world });

	const shown = async (screen: "game" | "inventory"): Promise<BridgeFrame> => {
		world.screen = screen;
		await Bun.sleep(120);
		const frame = (await sim.newestFrame()).unwrap();

		if (frame === null) throw new Error("the simulator drew no frame");

		return frame;
	};

	void sim.start();
	const chosen = await shown("inventory");

	await shown("game");
	const newer = await shown("inventory");
	const game = new Game(sim, systemClock);

	(await game.start()).unwrap();
	sim.answers.push(chosen, newer);
	const [clicked, observed] = await Promise.all([guiClick(game, "race", fence(1), { target: { group: "hotbar", index: 0 }, screen: chosen.screenId ?? 0 }), game.observe()]);

	expect(observed?.screen?.id).toBe(newer.screenId ?? undefined);
	expect(clicked).toEqual({ ok: false, error: { kind: "StaleScreen", phase: "application" } });
	expect(world.clicks).toEqual([]);
	sim.stop();
});

test("a slot click on a frame that came without its screen state, as when a menu kept changing between the reads, is StaleScreen and reaches no screen", async () => {
	const world = new World();
	const sim = new QueuedFrames({ clock: systemClock, world });

	void sim.start();
	world.screen = "inventory";
	await Bun.sleep(120);
	const frame = (await sim.newestFrame()).unwrap();

	if (frame === null) throw new Error("the simulator drew no frame");
	const game = new Game(sim, systemClock);

	(await game.start()).unwrap();
	sim.answers.push({ ...frame, screen: null });
	const clicked = await guiClick(game, "unpaired", fence(1), { target: { group: "hotbar", index: 0 }, screen: frame.screenId ?? 0 });

	expect(clicked).toEqual({ ok: false, error: { kind: "StaleScreen", phase: "application" } });
	expect(world.clicks).toEqual([]);
	sim.stop();
});
