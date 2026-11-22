import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { connect } from "../../mcsdk/src/client.ts";
import { openHeartbeats, type HeartbeatFired } from "../src/heartbeats.ts";
import { openRunPause } from "../src/run-pause.ts";
import { VirtualClock } from "./sim/virtual-clock.ts";
import { MCSDK_DIR, simRun } from "./support.ts";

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

describe("heartbeat requests on the broker", () => {
	test("set, list and cancel heartbeats from code; the fork socket refuses them, as does a run without heartbeats; a delay out of bounds is BadArgument", async () => {
		const { clock, heartbeats, fired } = heartbeatsAt();
		const run = await simRun(undefined, { heartbeats });

		try {
			const { core } = connect(run.layout.socket);

			expect((await core.heartbeat({ ms: 180_000, note: "check the furnace" })).unwrap()).toEqual({ id: "h1" });
			expect((await core.heartbeat({ ms: 300_000, every: true })).unwrap()).toEqual({ id: "h2" });
			expect((await core.send({ kind: "heartbeat.list" })).unwrap()).toEqual({
				heartbeats: [
					{ id: "h1", every: false, ms: 180_000, leftMs: 180_000, note: "check the furnace" },
					{ id: "h2", every: true, ms: 300_000, leftMs: 300_000, note: null },
				],
			});
			expect((await core.send({ kind: "heartbeat.cancel", heartbeat: "h2" })).unwrap()).toEqual({ cancelled: "h2" });
			expect(await core.send({ kind: "heartbeat.cancel", heartbeat: "h2" })).toMatchObject({ status: "error", error: { code: "bad-request", field: "/heartbeat" } });
			expect(await core.heartbeat({ ms: 4_999 })).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "ms" } });
			expect(await core.heartbeat({ ms: 86_400_001 })).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "ms" } });
			expect(await connect(`${run.layout.socket}.fork`).core.heartbeat({ ms: 5_000 })).toMatchObject({ status: "error", error: { kind: "NoControl" } });
			await clock.advance(180_000);
			expect(fired).toMatchObject([{ id: "h1", note: "check the furnace", everyMs: null }]);
		} finally {
			await run.stop();
		}

		const alone = await simRun();

		try {
			expect(await connect(alone.layout.socket).core.heartbeat({ ms: 5_000 })).toMatchObject({ status: "error", error: { kind: "BadArgument", message: expect.stringContaining("no heartbeats") } });
		} finally {
			await alone.stop();
		}
	});

	test("a ninth pending heartbeat is Busy", async () => {
		const { heartbeats } = heartbeatsAt();
		const run = await simRun(undefined, { heartbeats });

		try {
			const { core } = connect(run.layout.socket);

			for (let i = 0; i < 8; i++) expect((await core.heartbeat({ ms: 60_000 })).isOk()).toBe(true);
			expect(await core.send({ kind: "heartbeat", ms: 60_000 })).toMatchObject({ status: "error", error: { code: "busy", message: expect.stringContaining("cancel one") } });
		} finally {
			await run.stop();
		}
	});
});

describe("the heartbeat command", () => {
	const heartbeat = async (socket: string, ...args: string[]) => {
		const ran = Bun.spawn([process.execPath, join(MCSDK_DIR, "commands", "heartbeat.ts"), ...args], { env: { ...process.env, MCSDK_BROKER: socket }, stdout: "pipe", stderr: "pipe" });

		return { code: await ran.exited, out: await new Response(ran.stdout).text(), err: await new Response(ran.stderr).text() };
	};

	test("sets a heartbeat with the words after the delay as its note, lists and cancels it, and exits 2 on a delay out of bounds or badly written", async () => {
		const { heartbeats } = heartbeatsAt();
		const run = await simRun(undefined, { heartbeats });

		try {
			expect(await heartbeat(run.layout.socket, "in", "3m", "check", "the furnace")).toMatchObject({ code: 0, out: "heartbeat h1 in 3m\n" });
			expect(await heartbeat(run.layout.socket, "every", "90s")).toMatchObject({ code: 0, out: "heartbeat h2 every 1m30s\n" });
			expect((await heartbeat(run.layout.socket, "list")).out).toMatch(
				/^h1 {2}in 3m {2}next in 3m \(about \d{2}:\d{2}:\d{2} UTC\) {2}check the furnace\nh2 {2}every 1m30s {2}next in 1m30s \(about .*\)\n$/,
			);
			expect(await heartbeat(run.layout.socket, "cancel", "h1")).toMatchObject({ code: 0, out: "cancelled h1\n" });
			expect(await heartbeat(run.layout.socket, "cancel", "h1")).toMatchObject({ code: 1, err: expect.stringContaining("no heartbeat h1") });

			for (const delay of ["4s", "25h", "3", "3 m", "1.5h"]) expect(await heartbeat(run.layout.socket, "in", delay)).toMatchObject({ code: 2, err: expect.stringContaining("like 30s, 3m or 1h") });
			expect(heartbeats.list().map(({ id }) => id)).toEqual(["h2"]);
		} finally {
			await run.stop();
		}
	});
});
