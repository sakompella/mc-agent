import { describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import type { Observation } from "../../mcsdk/src/public.ts";
import { createImages, KEPT_DEATH_FRAMES, KEPT_FRAMES } from "../src/images.ts";
import { type Death, RESPAWN_DELAY_MS } from "../src/respawn.ts";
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

const observation = (frame: string): Observation => ({
	frame,
	width: 854,
	height: 480,
	png: `png of ${frame}`,
	capturedAt: new Date(0).toISOString(),
	screen: null,
	hud: null,
	hotbar: null,
	slots: [],
	carried: null,
	camera: null,
	inBlock: null,
	effects: null,
	inventory: null,
	sky: null,
	weather: null,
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
