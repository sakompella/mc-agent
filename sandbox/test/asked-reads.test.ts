import { expect, test } from "bun:test";
import type { HelperRead, Observation } from "../../mcsdk/src/public.ts";
import { BridgePort } from "../src/bridge/bridge-port.ts";
import { Game } from "../src/game.ts";
import { helperReadOptions } from "../src/helper-reads.ts";
import { LeasedMod, READ_PATHS } from "./sim/leased-mod.ts";

const ON = ["heightGrid", "crosshair", "entities", "visibleSurfaces", "around"] as const satisfies readonly HelperRead[];

const UNASKED = READ_PATHS.filter((path) => path !== "/height-grid");

const playing = () => {
	const mod = new LeasedMod();
	const port = new BridgePort({ ...helperReadOptions(ON), gridNames: false, baseUrl: "http://mod", token: "test", clock: mod.clock, fetch: mod.fetch });
	const game = new Game(port, mod.clock);

	const observe = async (reads: readonly HelperRead[] = []): Promise<Observation> => {
		const seen = await game.observe(reads, false);

		if (seen === null) throw new Error("the client answered no frame");

		return seen;
	};

	/** Observes every `everyMs` for `ms`. */
	const watch = async (reads: readonly HelperRead[], ms: number, everyMs: number): Promise<void> => {
		for (const until = mod.clock.now() + ms; mod.clock.now() < until; await mod.clock.sleep(everyMs)) await observe(reads);
	};

	return { mod, port, observe, watch };
};

/** The number each read of `seen` carries, by read. */
const marks = (seen: Observation) => ({
	heightGrid: seen.heightGrid === undefined ? undefined : Number(seen.heightGrid.rows[0]?.[0]),
	crosshair: seen.crosshair?.kind === "target" ? seen.crosshair.blocks : undefined,
	entities: seen.entities?.[0]?.blocks,
	visibleSurfaces: seen.visibleSurfaces?.[0]?.blocks,
	around: seen.around?.blocks[0]?.blocks,
});

test("an observe asks the mod for the reads it names, and for each other read once in 500 ms", async () => {
	const { mod, observe, watch } = playing();
	await observe(ON);
	const from = mod.asked.length;
	await watch(["heightGrid"], 2000, 5);

	expect(mod.count("/height-grid", from)).toBeGreaterThan(0);

	for (const path of UNASKED) {
		expect(mod.count(path, from)).toBeGreaterThanOrEqual(3);
		expect(mod.count(path, from)).toBeLessThanOrEqual(4);
	}
});

test("an observe that names no read gets none, and still keeps every read coming", async () => {
	const { mod, observe, watch } = playing();
	await observe(ON);
	await watch([], 6000, 100);
	expect(marks(await observe())).toEqual({ heightGrid: undefined, crosshair: undefined, entities: undefined, visibleSurfaces: undefined, around: undefined });
	const before = mod.clock.now();

	expect(Object.values(marks(await observe(ON)))).not.toContain(undefined);
	expect(mod.clock.now()).toBe(before);
});

test.each([0, 700, 1400])("the first ask for a read in 6 s, %d ms after the last observe, waits for nothing and is of the newest frame", async (pause) => {
	for (const read of ON) {
		const { mod, observe, watch } = playing();
		const other = read === "heightGrid" ? "crosshair" : "heightGrid";
		await observe(ON);
		await watch([other], 6000, 40);
		await mod.clock.sleep(pause);
		const before = mod.clock.now();
		const seen = await observe([read]);

		expect(mod.clock.now()).toBe(before);
		expect(seen.frame).toBe(`boot-1:${mod.frame}`);
		expect(marks(seen)[read]).toBe(LeasedMod.mark(mod.frame));
	}
});

test("each read alone is what it is among all of them, on the same frame", async () => {
	const { mod, observe } = playing();
	await observe(ON);
	await mod.clock.sleep(200);
	const all = await observe(ON);

	for (const read of ON) expect(await observe([read])).toEqual({ ...all, ...Object.fromEntries(ON.flatMap((name) => (name === read ? [] : [[name, undefined]]))) });
	expect(marks(all)).toEqual({
		heightGrid: LeasedMod.mark(mod.frame),
		crosshair: LeasedMod.mark(mod.frame),
		entities: LeasedMod.mark(mod.frame),
		visibleSurfaces: LeasedMod.mark(mod.frame),
		around: LeasedMod.mark(mod.frame),
	});
});

test("two observes at once each get their own reads of one frame", async () => {
	const { mod, observe } = playing();
	await observe(ON);
	await mod.clock.sleep(200);
	const [grid, around] = await Promise.all([observe(["heightGrid"]), observe(["around"])]);

	expect(grid.frame).toBe(around.frame);
	expect(marks(grid)).toMatchObject({ heightGrid: LeasedMod.mark(mod.frame), around: undefined });
	expect(marks(around)).toMatchObject({ heightGrid: undefined, around: LeasedMod.mark(mod.frame) });
});

test("a request the mod failed counts for nothing: the next observe asks again", async () => {
	const { mod, observe } = playing();
	await observe(ON);
	await mod.clock.sleep(600);
	mod.failing.set("/around", 500);
	const from = mod.asked.length;
	await observe(["heightGrid"]);
	await observe(["heightGrid"]);
	expect(mod.count("/around", from)).toBe(2);
	mod.failing.clear();
	await observe(["heightGrid"]);
	await observe(["heightGrid"]);
	expect(mod.count("/around", from)).toBe(3);
});

test("a client that started again is asked for every read at once, before control is taken again", async () => {
	const { mod, port, observe } = playing();
	await observe(ON);
	mod.restart();
	const from = mod.asked.length;
	await port.newestFrame(false, ["heightGrid"]);

	for (const path of UNASKED) expect(mod.count(path, from)).toBeGreaterThan(0);
	await mod.clock.sleep(80);
	const before = mod.clock.now();

	expect(marks(await observe(["around"])).around).toBe(LeasedMod.mark(mod.frame));
	expect(mod.clock.now()).toBe(before);
});

test("warming starts every read and waits only for those asked for", async () => {
	const { mod, port } = playing();
	mod.failing.set("/around", 503);
	const before = mod.clock.now();
	await port.warmReads(["crosshair"]);
	expect(mod.clock.now() - before).toBeLessThanOrEqual(100);

	for (const path of READ_PATHS) expect(mod.count(path)).toBeGreaterThan(0);
});

test("looks at one frame share its answers, and the next frame is asked for its own", async () => {
	const { mod, observe } = playing();
	await observe(ON);
	await mod.clock.sleep(80);
	const from = mod.asked.length;
	const first = await observe(["heightGrid"]);

	for (let look = 0; look < 5; look++) expect(await observe(["heightGrid"])).toEqual(first);
	expect(mod.count("/height-grid", from)).toBe(1);
	await mod.clock.sleep(80);
	expect(marks(await observe(["heightGrid"])).heightGrid).toBe(LeasedMod.mark(mod.frame));
	expect(mod.count("/height-grid", from)).toBe(2);
});

test("two observes at once ask for a read of their frame once, also when one of them only keeps it coming", async () => {
	const { mod, observe } = playing();
	await observe(ON);
	await mod.clock.sleep(560);
	const from = mod.asked.length;
	const [, around, again] = await Promise.all([observe(["heightGrid"]), observe(["around"]), observe(["around"])]);

	expect(marks(around).around).toBe(LeasedMod.mark(mod.frame));
	expect(around).toEqual(again);
	expect(mod.count("/around", from)).toBe(1);
});

test("a missing answer is not shared: the next look at the frame asks again", async () => {
	const { mod, port, observe } = playing();
	await observe(ON);
	mod.failing.set("/around", 503);
	await mod.clock.sleep(80);
	expect((await port.newestFrame(false, ["around"])).unwrap("missing")?.around).toBeNull();
	mod.failing.clear();
	expect((await port.newestFrame(false, ["around"])).unwrap("there")?.around).not.toBeNull();
});

test("a client that started again shares nothing with the one before, whose frames had the same numbers", async () => {
	const { mod, observe } = playing();
	await observe(ON);
	const { frame } = mod;
	await observe(["crosshair"]);
	const askedAt = mod.clock.now();
	mod.restart();
	const from = mod.asked.length;
	await mod.clock.sleep((frame - 1) * 80);
	expect(mod.frame).toBe(frame);
	expect(mod.clock.now() - askedAt).toBeLessThan(500);
	await observe(["crosshair"]);
	expect(mod.count("/crosshair", from)).toBeGreaterThan(0);
});
