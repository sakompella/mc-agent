import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result } from "better-result";
import { systemClock } from "../src/bridge/clock.ts";
import type { GamePort } from "../src/bridge/port.ts";
import { imageRef } from "../src/launcher.ts";
import { programmingBridgePort } from "../src/game.ts";
import { ModBridge } from "./sim/mod-bridge.ts";
import { startRuntime } from "../src/runtime.ts";
import { GameSim } from "./sim/game-sim.ts";
import { World } from "./sim/world.ts";
import { hostUnshare, readTrace, SIM_ABOUT, SIM_IMAGE } from "./support.ts";

test("a stop whose broker cannot close the game still removes the sockets, closes the trace and finishes the manifest, names the failed step, and answers the same when called again", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "runtime-test-")));
	const sim = new GameSim({ clock: systemClock, world: new World() });

	const port: GamePort = {
		capabilities: () => sim.capabilities(),
		time: () => sim.time(),
		newestFrame: () => sim.newestFrame(),
		readScreen: () => sim.readScreen(),
		acquire: (session) => sim.acquire(session),
		retake: (lost) => sim.retake(lost),
		submit: (command) => sim.submit(command),
		revoke: (session, generation) => sim.revoke(session, generation),
		status: (session) => sim.status(session),
		readChat: (after) => sim.readChat(after),
		readSubtitles: (after) => sim.readSubtitles(after),
		readGameEvents: (after) => sim.readGameEvents(after),
		sendChat: (id, text) => sim.sendChat(id, text),
		close: async () => {
			throw new Error("the bridge is gone");
		},
	};

	void sim.start();

	const runtime = (
		await startRuntime({
			runsRoot: root,
			run: "stopping",
			image: imageRef("unused.test/image:1").unwrap(),
			port,
			clock: systemClock,
			about: SIM_ABOUT,
			unshare: hostUnshare,
			inspectImage: async () => Result.ok(SIM_IMAGE),
		})
	).unwrap();

	const { layout } = runtime;
	const earlier = [{ step: "main loop", message: "earlier" }];
	const failures = await runtime.stop({ ended: "stopped" }, earlier);

	expect(failures).toEqual([...earlier, { step: "broker: game", message: "the bridge is gone" }]);
	expect(await runtime.stop({ ended: "time" })).toBe(failures);
	expect([layout.socket, layout.forkSocket, layout.runtimeSocket].filter((path) => existsSync(path))).toEqual([]);
	expect(JSON.parse(readFileSync(layout.manifest, "utf8"))).toMatchObject({ status: "finished", outcome: { ended: "stopped" }, stopFailures: failures });
	expect(readTrace(layout.trace).some((line) => line.name === "workspace.saved")).toBe(true);
	sim.stop();
	rmSync(root, { recursive: true, force: true });
});

describe("a stop on the real bridge port", () => {
	const stopOn = async (before: (bridge: ModBridge) => void) => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "runtime-test-")));
		const bridge = new ModBridge("stop-test-token");
		const port = programmingBridgePort({ baseUrl: bridge.url, token: "stop-test-token", clock: systemClock });

		const runtime = (
			await startRuntime({
				runsRoot: root,
				run: "stop",
				image: imageRef("unused.test/image:1").unwrap(),
				port,
				clock: systemClock,
				about: SIM_ABOUT,
				unshare: hostUnshare,
				inspectImage: async () => Result.ok(SIM_IMAGE),
			})
		).unwrap();

		before(bridge);
		const failures = await runtime.stop();
		const manifest = JSON.parse(readFileSync(runtime.layout.manifest, "utf8"));

		bridge.stop();
		rmSync(root, { recursive: true, force: true });

		return { failures, manifest, session: bridge.session };
	};

	test("records a release the bridge failed, and one that never reached it, as the game step's failure", async () => {
		for (const before of [
			(bridge: ModBridge) => {
				bridge.failRelease = true;
			},
			(bridge: ModBridge) => bridge.stop(),
		]) {
			const { failures, manifest } = await stopOn(before);

			expect(failures.map(({ step }) => step)).toEqual(["broker: game"]);
			expect(manifest.stopFailures).toEqual(failures);
		}
	});

	test("releases its session, and takes a session a newer run replaced as no failure", async () => {
		expect(await stopOn(() => undefined)).toMatchObject({ failures: [], session: null });
		const replaced = await stopOn((bridge) => void bridge.acquire());

		expect(replaced.failures).toEqual([]);
		expect(replaced.session).not.toBeNull();
	});
});

for (const closeFirst of [false, true]) {
	test(`control loss ${closeFirst ? "after input closes is only noted" : "before input closes pauses the run until control is back"}, and the played outcome stands`, async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "runtime-loss-")));
		const sim = new GameSim({ clock: systemClock, world: new World() });
		void sim.start();

		const runtime = (
			await startRuntime({
				runsRoot: root,
				run: "run",
				image: imageRef("unused.test/image:1").unwrap(),
				port: sim,
				clock: systemClock,
				about: SIM_ABOUT,
				unshare: hostUnshare,
				inspectImage: async () => Result.ok(SIM_IMAGE),
			})
		).unwrap();

		try {
			if (closeFirst) await runtime.closeGame();
			const paused: boolean[] = [];
			const resumed = Promise.withResolvers<void>();

			runtime.pause.listen((now) => {
				paused.push(now);

				if (!now) resumed.resolve();
			});
			sim.loseControl("test lease loss");

			if (!closeFirst) {
				await resumed.promise;
				expect(paused).toEqual([true, false]);
				await runtime.closeGame();
			}

			expect(await runtime.stop({ ended: "time" })).toEqual([]);
			const manifest = JSON.parse(readFileSync(runtime.layout.manifest, "utf8"));
			expect(manifest.outcome).toEqual({ ended: "time" });
			const control = readTrace(runtime.layout.trace).filter((line) => line.name === "control.lost" || line.name === "control.regained");
			expect(control).toMatchObject(
				closeFirst ? [{ name: "control.lost", attrs: { afterInputClosed: true } }] : [{ name: "control.lost", attrs: { afterInputClosed: false } }, { name: "control.regained" }],
			);

			const pauses = existsSync(runtime.layout.rateLimits)
				? readFileSync(runtime.layout.rateLimits, "utf8")
						.trim()
						.split("\n")
						.map((line) => JSON.parse(line).kind)
				: [];

			expect(pauses).toEqual(closeFirst ? [] : ["control-lost", "control-regained"]);
		} finally {
			await runtime.stop();
			sim.stop();
			rmSync(root, { recursive: true, force: true });
		}
	});
}

test("a control loss heard while the runtime starts, before the broker listens, fails the run cleanly", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "runtime-loss-")));
	const sim = new GameSim({ clock: systemClock, world: new World() });
	const acquire = sim.acquire.bind(sim);
	const unhandled: string[] = [];
	const hear = (reason: Error) => void unhandled.push(reason.message);

	sim.acquire = async (session) => {
		const acquired = await acquire(session);

		queueMicrotask(() => sim.loseControl("lost while starting"));

		return acquired;
	};

	process.on("unhandledRejection", hear);
	void sim.start();

	const runtime = (
		await startRuntime({
			runsRoot: root,
			run: "run",
			image: imageRef("unused.test/image:1").unwrap(),
			port: sim,
			clock: systemClock,
			about: SIM_ABOUT,
			unshare: hostUnshare,
			inspectImage: async () => Result.ok(SIM_IMAGE),
		})
	).unwrap();

	try {
		expect((await runtime.failure).message).toContain("input could not be held back");
		await runtime.stop({ ended: "time" });
		expect(JSON.parse(readFileSync(runtime.layout.manifest, "utf8")).outcome).toMatchObject({ infrastructure: { kind: "control-lost", gaveUp: "unheld" } });
		expect(unhandled).toEqual([]);
	} finally {
		process.off("unhandledRejection", hear);
		await runtime.stop();
		sim.stop();
		rmSync(root, { recursive: true, force: true });
	}
});

test("a control loss after another sender took the bridge fails the run as an infrastructure failure, and the run stays paused", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "runtime-loss-")));
	const sim = new GameSim({ clock: systemClock, world: new World() });
	void sim.start();

	const runtime = (
		await startRuntime({
			runsRoot: root,
			run: "run",
			image: imageRef("unused.test/image:1").unwrap(),
			port: sim,
			clock: systemClock,
			about: SIM_ABOUT,
			unshare: hostUnshare,
			inspectImage: async () => Result.ok(SIM_IMAGE),
		})
	).unwrap();

	try {
		sim.takeOver();
		sim.loseControl("foreign-session");

		expect((await runtime.failure).message).toContain("another sender holds the bridge");
		expect(runtime.pause.paused()).toBe(true);
		expect(await runtime.stop({ ended: "time" })).toEqual([]);
		expect(JSON.parse(readFileSync(runtime.layout.manifest, "utf8")).outcome).toMatchObject({ infrastructure: { kind: "control-lost", reason: "foreign-session", gaveUp: "foreign" } });
	} finally {
		await runtime.stop();
		sim.stop();
		rmSync(root, { recursive: true, force: true });
	}
});
