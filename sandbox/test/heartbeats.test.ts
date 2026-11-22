import { describe, expect, test } from "bun:test";
import { openHeartbeats, type HeartbeatFired } from "../src/heartbeats.ts";
import { openRunPause } from "../src/run-pause.ts";
import { VirtualClock } from "./sim/virtual-clock.ts";

/** Heartbeats on a clock the test moves, with the run's pause, and what their listener heard. */
const heartbeatsAt = () => {
	const clock = new VirtualClock();
	const pause = openRunPause(clock);
	const heartbeats = openHeartbeats(clock, pause);
	const fired: (HeartbeatFired & { at: number })[] = [];
	const pending: number[] = [];

	heartbeats.listen({ fired: (beat) => fired.push({ ...beat, at: clock.now() }), pending: (oneShots) => pending.push(oneShots) });

	return { clock, pause, heartbeats, fired, pending };
};

describe("the run's heartbeats", () => {
	test("a one-shot fires once after its delay and stops counting as pending; a recurring one fires each period and never counts", async () => {
		const { clock, heartbeats, fired, pending } = heartbeatsAt();

		expect(heartbeats.set({ ms: 10_000, every: false, note: "check the furnace" }).unwrap()).toEqual({ id: "h1" });
		expect(heartbeats.set({ ms: 6_000, every: true, note: null }).unwrap()).toEqual({ id: "h2" });
		await clock.advance(20_000);

		expect(fired.map(({ id, everyMs, note, count, at }) => ({ id, everyMs, note, count, at }))).toEqual([
			{ id: "h2", everyMs: 6_000, note: null, count: 1, at: 6_000 },
			{ id: "h1", everyMs: null, note: "check the furnace", count: 1, at: 10_000 },
			{ id: "h2", everyMs: 6_000, note: null, count: 2, at: 12_000 },
			{ id: "h2", everyMs: 6_000, note: null, count: 3, at: 18_000 },
		]);
		expect(pending).toEqual([0, 1, 0]);
		expect(heartbeats.list()).toEqual([{ id: "h2", every: true, ms: 6_000, leftMs: 4_000, note: null }]);
	});

	test("time the run is paused does not count toward a heartbeat's delay", async () => {
		const { clock, pause, heartbeats, fired } = heartbeatsAt();

		heartbeats.set({ ms: 10_000, every: false, note: null });
		await clock.advance(4_000);
		pause.pause();
		await clock.advance(30_000);
		expect(heartbeats.list()).toMatchObject([{ id: "h1", leftMs: 6_000 }]);
		pause.resume();
		await clock.advance(10_000);

		expect(fired.map(({ at }) => at)).toEqual([40_000]);
	});

	test("a heartbeat set while the run is paused starts counting at the resume", async () => {
		const { clock, pause, heartbeats, fired } = heartbeatsAt();

		pause.pause();
		heartbeats.set({ ms: 5_000, every: false, note: null });
		await clock.advance(10_000);
		pause.resume();
		await clock.advance(10_000);

		expect(fired.map(({ at }) => at)).toEqual([15_000]);
	});

	test("a cancelled heartbeat never fires, and an unknown id cancels nothing", async () => {
		const { clock, heartbeats, fired, pending } = heartbeatsAt();

		heartbeats.set({ ms: 5_000, every: false, note: null });
		heartbeats.set({ ms: 5_000, every: true, note: null });
		expect(heartbeats.cancel("h1")).toBe(true);
		expect(heartbeats.cancel("h2")).toBe(true);
		expect(heartbeats.cancel("h2")).toBe(false);
		await clock.advance(20_000);

		expect(fired).toEqual([]);
		expect(pending).toEqual([0, 1, 0]);
	});

	test("at most 8 are pending at once, and after the end none fires and none can be set", async () => {
		const { clock, heartbeats, fired } = heartbeatsAt();

		for (let i = 0; i < 8; i++) expect(heartbeats.set({ ms: 5_000, every: i % 2 === 0, note: null }).isOk()).toBe(true);
		expect(heartbeats.set({ ms: 5_000, every: false, note: null }).isErr()).toBe(true);
		heartbeats.end();
		await clock.advance(20_000);

		expect(fired).toEqual([]);
		expect(heartbeats.list()).toEqual([]);
		expect(heartbeats.set({ ms: 5_000, every: false, note: null })).toMatchObject({ status: "error", error: "ended" });
	});
});
