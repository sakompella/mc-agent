import { describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import type { Observation } from "../../mcsdk/src/public.ts";
import { createImages, KEPT_DEATH_FRAMES, KEPT_FRAMES } from "../src/images.ts";
import type { ActionOutcome } from "../src/protocol.ts";
import { type Death, RESPAWN_DELAY_MS, RESPAWN_PRESSES, watchDeaths } from "../src/respawn.ts";
import { World } from "./sim/world.ts";
import { readTrace, type SimRuntime, simRuntime } from "./support.ts";

const until = async (held: () => boolean, ms = 10_000): Promise<void> => {
	const end = performance.now() + ms;

	while (!held() && performance.now() < end) await Bun.sleep(10);

	if (!held()) throw new Error("timed out waiting");
};

/** Long enough for the event journal's poll (every 250 ms) to see the screen the respawn press left, so the next death opens the death screen again as a new death. */
const SCREEN_POLLS_MS = 600;

/** A runtime against a world whose client never respawns by itself, and the deaths it hears. */
const deadlyRun = async (): Promise<{ t: SimRuntime; world: World; deaths: Death[]; die: () => Promise<Death> }> => {
	const world = new World([], { autoRespawnMs: null });
	const t = await simRuntime({}, world);
	const deaths: Death[] = [];

	t.runtime.deaths.listen((death) => deaths.push(death));

	return {
		t,
		world,
		deaths,
		die: async () => {
			const before = deaths.length;

			await Bun.sleep(SCREEN_POLLS_MS);
			world.screen = "death";
			await until(() => deaths.length > before);

			const death = deaths[before];

			if (death === undefined) throw new Error("no death heard");

			return death;
		},
	};
};

describe("deaths, against the game simulator", () => {
	test("each death keeps the death screen's frame, is traced, and respawn is pressed after the delay", async () => {
		const { t, world, deaths, die } = await deadlyRun();
		const first = await die();

		expect(first.frame).not.toBeNull();
		expect(first.respawn.ok).toBe(true);
		expect(world.screen).toBe("game");
		expect(world.taps).toEqual(["respawn"]);
		await die();
		expect(new Set(deaths.map((death) => death.seq)).size).toBe(2);
		expect(world.taps).toEqual(["respawn", "respawn"]);
		await t.runtime.stop();

		const traced = readTrace(t.runtime.layout.trace).filter((line) => line.name === "death");

		expect(traced.map((line) => [line.kind, line.status, line.attrs.frame])).toEqual(deaths.map((death) => ["event", "ok", death.frame]));
		expect(traced.every((line) => Date.parse(line.end ?? "") - Date.parse(line.start) >= RESPAWN_DELAY_MS)).toBe(true);
		t.remove();
	}, 60_000);

	test("a run that starts on the death screen handles that death too, and a listener that comes after it still hears it", async () => {
		const world = new World([], { autoRespawnMs: null });

		world.screen = "death";
		const t = await simRuntime({}, world);

		await until(() => readTrace(t.runtime.layout.trace).some((line) => line.name === "death"));
		const deaths: Death[] = [];

		t.runtime.deaths.listen((death) => deaths.push(death));
		expect(world.taps).toEqual(["respawn"]);
		expect(deaths).toHaveLength(1);
		expect(deaths[0]?.respawn.ok).toBe(true);
		await t.stop();
	}, 60_000);
});

describe("the respawn press", () => {
	const unknown: ActionOutcome = { ok: false, error: { kind: "ApplicationUnknown", phase: "application", command: "respawn.a1.1" } };
	const applied: ActionOutcome = { ok: true, value: { command: "respawn.a2.1", appliedAt: 1 } };

	/** Watches one death whose presses end as `outcomes` say, on a client that still shows `lingering`, null for no frame, for `lingers` looks after the first press, and answers the death, the number of presses and the looks left. */
	const watched = async (
		outcomes: ActionOutcome[],
		lingers = 0,
		lingering: Pick<Observation, "screen"> | null = { screen: { kind: "death" } },
	): Promise<{ death: Death; presses: number; lingers: number }> => {
		const heard: Death[] = [];
		let presses = 0;
		let read = 0;

		const watch = watchDeaths({
			events: { read: async () => (read++ === 0 ? { cursor: 1, events: [{ kind: "death", seq: 1, time: new Date(0).toISOString() }] } : (await Bun.sleep(10), { cursor: 1, events: [] })) },
			observe: async () => null,
			look: async () => (presses > 0 && lingers-- > 0 ? lingering : { screen: { kind: "game" } }),
			keep: () => undefined,
			respawn: async () => outcomes[Math.min(presses++, outcomes.length - 1)] ?? applied,
			onDeath: (death) => heard.push(death),
		});

		await until(() => heard.length === 1, RESPAWN_DELAY_MS + 5000);
		await watch.stop();
		const [death] = heard;

		if (death === undefined) throw new Error("no death heard");

		return { death, presses, lingers };
	};

	test("a death is told once the client shows the game again, which it does some time after the press is applied", async () => {
		expect((await watched([applied], 4)).lingers).toBe(-1);
	}, 10_000);

	test("a client that gives no frame after the press is not taken to show the game again", async () => {
		expect((await watched([applied], 4, null)).lingers).toBe(-1);
	}, 10_000);

	test("a death whose screen stays up after the press is told all the same", async () => {
		expect((await watched([applied], 1_000_000)).death.respawn).toEqual(applied);
	}, 20_000);

	test("an unknown press is pressed again, since a program's one-shot input may have superseded one the client applied", async () => {
		const { death, presses } = await watched([unknown, unknown, applied]);

		expect(death.respawn).toEqual(applied);
		expect(presses).toBe(3);
	}, 10_000);

	test("a press that stays unknown is given up on after RESPAWN_PRESSES", async () => {
		const { death, presses } = await watched([unknown]);

		expect(death.respawn).toEqual(unknown);
		expect(presses).toBe(RESPAWN_PRESSES);
	}, 10_000);

	test("a press that failed another way is not repeated", async () => {
		const gone: ActionOutcome = { ok: false, error: { kind: "ClientGone", phase: "dispatch" } };
		const { death, presses } = await watched([gone]);

		expect(death.respawn).toEqual(gone);
		expect(presses).toBe(1);
	}, 10_000);
});

const observation = (frame: string): Observation => ({
	frame,
	width: 854,
	height: 480,
	png: `png of ${frame}`,
	capturedAt: new Date(0).toISOString(),
	slots: [],
});

test("property: a death's frame resolves however many frames are observed after it until KEPT_DEATH_FRAMES newer deaths, while a frame only observed goes after KEPT_FRAMES newer ones", async () => {
	await hegel.testAsync(
		async (tc) => {
			const images = createImages(async () => ({ ok: false, reason: "missing" }));
			const deaths = tc.draw(gs.integers({ minValue: 0, maxValue: 2 * KEPT_DEATH_FRAMES }));
			const observed = tc.draw(gs.integers({ minValue: 0, maxValue: 2 * KEPT_FRAMES }));

			images.remember(observation("seen"));
			images.keep(observation("death"));

			for (let n = 0; n < Math.max(deaths, observed); n++) {
				if (n < deaths) images.keep(observation(`death-${n}`));

				if (n < observed) images.remember(observation(`f${n}`));
			}

			expect((await images.resolve("death")).isOk()).toBe(deaths < KEPT_DEATH_FRAMES);
			expect((await images.resolve("seen")).isOk()).toBe(observed < KEPT_FRAMES);
		},
		{ testCases: 200 },
	);
});
