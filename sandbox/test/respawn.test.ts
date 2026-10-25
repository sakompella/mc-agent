import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import type { Observation } from "../../mcsdk/src/types.ts";
import { createImages, KEPT_DEATH_FRAMES, KEPT_FRAMES } from "../src/images.ts";
import { type Death, RESPAWN_DELAY_MS } from "../src/respawn.ts";
import { World } from "./sim/world.ts";
import { readTrace, type SimRuntime, simRuntime } from "./support.ts";

const until = async (held: () => boolean, ms = 10_000): Promise<void> => {
	const end = performance.now() + ms;

	while (!held() && performance.now() < end) await Bun.sleep(10);

	if (!held()) throw new Error("timed out waiting");
};

/** A runtime against a world whose client never respawns by itself, and the deaths it hears. */
const deadlyRun = async (autoRespawn: boolean): Promise<{ t: SimRuntime; world: World; deaths: Death[]; die: () => Promise<Death> }> => {
	const world = new World([], { autoRespawnMs: null });
	const t = await simRuntime({ autoRespawn }, world);
	const deaths: Death[] = [];

	t.runtime.deaths.listen((death) => deaths.push(death));

	return {
		t,
		world,
		deaths,
		die: async () => {
			const before = deaths.length;

			world.screen = "death";
			await until(() => deaths.length > before);

			const death = deaths[before];

			if (death === undefined) throw new Error("no death heard");

			return death;
		},
	};
};

describe("deaths, against the game simulator", () => {
	test("with auto-respawn on, each death keeps the death screen's frame, is traced, and respawn is pressed after the delay", async () => {
		const { t, world, deaths, die } = await deadlyRun(true);
		const first = await die();

		expect(first.frame).not.toBeNull();
		expect(first.respawn?.ok).toBe(true);
		expect(world.screen).toBe("game");
		expect(world.taps).toEqual(["respawn"]);
		expect((await t.runtime.image(first.frame ?? "")).isOk()).toBe(true);
		await die();
		expect(new Set(deaths.map((death) => death.seq)).size).toBe(2);
		expect(world.taps).toEqual(["respawn", "respawn"]);
		await t.runtime.stop();

		const traced = readTrace(t.runtime.layout.trace).filter((line) => line.name === "death");

		expect(traced.map((line) => [line.kind, line.status, line.attrs.frame])).toEqual(deaths.map((death) => ["event", "ok", death.frame]));
		expect(traced.every((line) => Date.parse(line.end ?? "") - Date.parse(line.start) >= RESPAWN_DELAY_MS)).toBe(true);
		expect(JSON.parse(readFileSync(t.runtime.layout.manifest, "utf8")).switches.autoRespawn).toBe(true);
		t.remove();
	}, 60_000);

	test("with auto-respawn off, the death is heard with its frame, the death screen stays, and agent code presses respawn itself", async () => {
		const { t, world, die } = await deadlyRun(false);
		const death = await die();

		expect(death.frame).not.toBeNull();
		expect(death.respawn).toBeNull();
		await Bun.sleep(RESPAWN_DELAY_MS + 500);
		expect(world.screen).toBe("death");
		expect(world.taps).toEqual([]);
		const pressed = await t.runtime.repl.eval({ code: `const { mcsdk } = await import("mcsdk"); (await mcsdk.core.interact({ key: "respawn" })).ok`, timeoutMs: 10_000, takeControl: true, supersede: false, startedBy: null });

		expect(pressed.isOk() && pressed.value.result).toBe(true);
		expect(world.screen).toBe("game");
		await t.runtime.stop();
		expect(JSON.parse(readFileSync(t.runtime.layout.manifest, "utf8")).switches.autoRespawn).toBe(false);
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
		expect(deaths[0]?.respawn?.ok).toBe(true);
		expect((await t.runtime.image(deaths[0]?.frame ?? "")).isOk()).toBe(true);
		await t.stop();
	}, 60_000);
});

const observation = (frame: string): Observation => ({ frame, png: `png of ${frame}`, capturedAt: new Date(0).toISOString(), screen: null, hud: null, slots: [], carried: null });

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
