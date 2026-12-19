import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxToolCall } from "@earendil-works/pi-ai";
import { type MainLoop } from "../src/main-loop.ts";
import { World } from "./sim/world.ts";
import { MCSDK_DIR, rawConnection, simRuntime, testerSays } from "./support.ts";
import { ABOUT, NUDGE, PLAIN_NUDGE, RUN_STARTED, START, STOP_NOTE, handHeartbeats, openTimed, scriptedModel, until } from "./main-loop-support.ts";

describe("the main loop, with a scripted model, against the game simulator", () => {
	test("a turn that ends with nothing of the agent's running brings a nudge at once, and so does each turn after it, with no cap", async () => {
		const t = await simRuntime({ about: ABOUT });
		const model = scriptedModel(() => []);
		const loop = await openTimed(t, model);

		await loop.deliver(START);
		await until(() => model.heard.length >= 11);
		await Bun.sleep(500);
		await loop.stop();

		expect(model.heard.slice(0, 11)).toEqual([RUN_STARTED, ...Array.from({ length: 10 }, () => PLAIN_NUDGE)]);
		expect(loop.nudges()).toBeGreaterThanOrEqual(10);
		await t.stop();
	}, 60_000);

	test("with nudge pacing, once the last replies in a row had no tool call the nudge at a stop comes only after the wait", async () => {
		const t = await simRuntime({ about: ABOUT });
		const model = scriptedModel(() => []);
		const loop = await openTimed(t, model, { nudgePacing: { after: 2, waitMs: 2000 } });

		await loop.deliver(START);
		await until(() => model.heard.length >= 2);
		await Bun.sleep(1000);
		expect(model.heard).toHaveLength(2);
		await until(() => model.heard.length >= 3);
		await loop.stop();

		expect(model.heard).toEqual([RUN_STARTED, PLAIN_NUDGE, PLAIN_NUDGE]);
		await t.stop();
	}, 60_000);

	test("a warm act runtime lets the loop nudge again once a separate program disconnects", async () => {
		const t = await simRuntime({ about: ABOUT });
		const model = scriptedModel((heard) => (heard === RUN_STARTED ? [fauxToolCall("act", { code: "1 + 1" })] : []));
		const program = rawConnection(t.runtime.layout.socket);
		const loop = await openTimed(t, model, { act: join(MCSDK_DIR, "commands", "act.ts") });

		try {
			expect(await program.send({ id: "h", kind: "hello" })).toMatchObject({ ok: true });
			await loop.deliver(START);
			await until(() => model.answers() === 1);
			expect(model.results[0]?.text).toContain("act 1: ok");
			await Bun.sleep(200);
			expect(model.heard).toEqual([RUN_STARTED]);
			program.socket.end();
			await until(() => model.heard.length > 1, 3000);
			expect(model.heard[1]).toBe(PLAIN_NUDGE);
		} finally {
			program.socket.destroy();
			await loop.stop();
			await t.stop();
		}
	}, 60_000);

	test("a program connected to the broker keeps the run from a stop: the nudge comes once it hangs up", async () => {
		const t = await simRuntime({ about: ABOUT });
		const model = scriptedModel(() => []);
		const program = rawConnection(t.runtime.layout.socket);

		expect(await program.send({ id: "h", kind: "hello" })).toMatchObject({ ok: true });
		const loop = await openTimed(t, model);

		await loop.deliver(START);
		await until(() => model.answers() === 1);
		await Bun.sleep(500);
		const heardWhileConnected = model.heard.length;

		program.socket.end();
		await until(() => model.heard.length >= 4);
		await loop.stop();

		expect(heardWhileConnected).toBe(1);
		expect(model.heard.slice(1).every((heard) => heard.startsWith(NUDGE))).toBe(true);
		await t.stop();
	}, 60_000);

	test("a pending one-shot heartbeat holds off the nudge; each heartbeat that fires starts a turn with its note, and the nudge comes once none is pending", async () => {
		const t = await simRuntime({ about: ABOUT });
		const model = scriptedModel(() => []);
		const heartbeats = handHeartbeats();
		const loop = await openTimed({ ...t, runtime: { ...t.runtime, heartbeats } }, model);
		const time = new Date().toISOString();

		heartbeats.hear()?.pending(1);
		await loop.deliver(START);
		await until(() => model.answers() === 1);
		await Bun.sleep(500);
		const heardWhilePending = model.heard.length;

		heartbeats.hear()?.fired({ id: "h2", everyMs: 300_000, note: null, time, count: 1 });
		await until(() => model.answers() === 2);
		await Bun.sleep(500);
		const heardWithRecurring = model.heard.length;

		heartbeats.hear()?.fired({ id: "h1", everyMs: null, note: "check the furnace", time, count: 1 });
		heartbeats.hear()?.pending(0);
		await until(() => model.heard.length >= 4);
		await loop.stop();

		expect(heardWhilePending).toBe(1);
		expect(heardWithRecurring).toBe(2);
		expect(model.heard.slice(0, 4)).toEqual([RUN_STARTED, "Heartbeat h2 (every 5m).", "Heartbeat h1: check the furnace", PLAIN_NUDGE]);
		expect(heartbeats.hear()).toBeNull();
		await t.stop();
	}, 60_000);

	test("a running watch-damage.ts holds off the nudge, its note starts a turn like any message, and the nudge comes once it ends", async () => {
		const world = new World();
		const t = await simRuntime({ about: ABOUT }, world);
		const model = scriptedModel(() => []);
		const watcher = join(t.root, "watch-damage.ts");

		writeFileSync(watcher, readFileSync(join(import.meta.dir, "..", "code-template", "watch-damage.ts"), "utf8"));
		const watching = Bun.spawn(["bun", "run", watcher], { cwd: t.root, env: { ...process.env, MCSDK_BROKER: t.runtime.layout.socket }, stdout: "ignore" });

		await new Promise<void>((connected) => t.runtime.executions.listen((live) => (live > 0 ? connected() : undefined)));
		t.runtime.executions.listen(null);
		const loop = await openTimed(t, model);

		await loop.deliver(START);
		await until(() => model.answers() === 1);
		world.health = 14;
		await until(() => model.heard.length === 2);
		await Bun.sleep(500);
		const heardWhileWatching = [...model.heard];

		watching.kill();
		await until(() => model.heard.length >= 3);
		await loop.stop();

		expect(heardWhileWatching).toEqual([RUN_STARTED, expect.stringMatching(new RegExp(`^Note from ${watcher}: health 20 -> 14 at \\d{2}:\\d{2}:\\d{2} UTC$`))]);
		expect(model.heard[2]).toStartWith(NUDGE);
		await t.stop();
	}, 60_000);

	test("a message on its way when a turn ends starts the next turn, and the nudge comes only after that one", async () => {
		const t = await simRuntime({ about: ABOUT });
		let loop: MainLoop | null = null;

		const model = scriptedModel((heard) => {
			if (heard === "Chat from tester: a") void loop?.deliver(testerSays("b"));

			return [];
		});

		loop = await openTimed(t, model);
		await loop.deliver(testerSays("a"));
		await until(() => model.heard.length >= 5);
		await loop.stop();

		expect(model.heard.slice(0, 2)).toEqual(["Chat from tester: a", "Chat from tester: b"]);
		expect(model.heard.slice(2).every((heard) => heard.startsWith(NUDGE))).toBe(true);
		await t.stop();
	}, 60_000);

	test("a nudge tells the facts the player could see: what it holds, the milestones its chat showed and the next one missing, and after a death its line and what it lost", async () => {
		const world = new World([], { autoRespawnMs: null });
		const t = await simRuntime({ about: ABOUT }, world);
		const model = scriptedModel(() => []);

		const loop = await openTimed(t, model, {
			player: "lamo",
			milestones: [
				{ title: "Stone Age", needs: "mine stone with a pickaxe" },
				{ title: "Acquire Hardware", needs: "smelt an iron ingot" },
			],
		});

		world.give({ name: "oak_log", count: 12 });
		t.sim.chat.arrive(null, "lamo has made the advancement [Stone Age]");
		await loop.deliver(START);
		await until(() => model.heard.some((heard) => heard.includes("Holding now: 12 oak_log.") && heard.includes("Milestones reached: Stone Age.")), 10_000);

		const nudge = model.heard.findLast((heard) => heard.startsWith(NUDGE) && heard.includes("Milestones reached: Stone Age."));

		expect(nudge).toBe(`${NUDGE} 1 hour left. Nothing of yours is running.\nHolding now: 12 oak_log.\nMilestones reached: Stone Age.\nNext: Acquire Hardware (smelt an iron ingot).\n${STOP_NOTE}`);

		await Bun.sleep(2500);
		t.sim.chat.arrive(null, "lamo drowned");
		world.items.clear();
		world.screen = "death";
		await until(() => model.heard.some((heard) => heard.startsWith(NUDGE) && heard.includes("Last death at")), 10_000);
		await loop.stop();

		const after = model.heard.findLast((heard) => heard.startsWith(NUDGE) && heard.includes("Last death at"));

		expect(after).toMatch(/\nLast death at \d\d:\d\d:\d\d UTC, 0:00:00 elapsed: lamo drowned\. It lost 12 oak_log\.\nHolding now: nothing\.\nMilestones reached: Stone Age\./);
		await t.stop();
	}, 60_000);
});
