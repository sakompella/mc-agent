import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result } from "better-result";
import { connect } from "../../mcsdk/src/client.ts";
import { systemClock } from "../src/bridge/clock.ts";
import type { GamePort } from "../src/bridge/port.ts";
import { helperReadsFact } from "../src/helper-reads.ts";
import { imageRef } from "../src/launcher.ts";
import { programmingBridgePort } from "../src/game.ts";
import { ModBridge } from "./sim/mod-bridge.ts";
import { deciderModel } from "../src/models/decider.ts";
import { LIBRARY_STORE, runLayout, startRuntime } from "../src/runtime.ts";
import { GameSim } from "./sim/game-sim.ts";
import { World } from "./sim/world.ts";
import { hostUnshare, readTrace, SIM_ABOUT, SIM_IMAGE, simRuntime } from "./support.ts";

const SDK_SOURCE = join(import.meta.dir, "..", "..", "mcsdk");

const CODE_TEMPLATE = join(import.meta.dir, "..", "code-template");

describe("a run's workspace", () => {
	test("starts with the SDK's readme in docs and the example program in code, whatever directory the caller runs from", async () => {
		const from = process.cwd();

		process.chdir(tmpdir());

		try {
			const t = await simRuntime();
			const { workspace } = t.runtime.layout;

			try {
				expect(readdirSync(join(workspace, "docs")).toSorted()).toEqual(["HARNESS.md", "README.md"]);
				expect(readFileSync(join(workspace, "docs", "README.md"), "utf8")).toBe(readFileSync(join(SDK_SOURCE, "README.md"), "utf8"));
				expect(readdirSync(join(workspace, "code")).sort()).toEqual(readdirSync(CODE_TEMPLATE).sort());
				expect(readdirSync(CODE_TEMPLATE).filter((name) => readFileSync(join(workspace, "code", name), "utf8") !== readFileSync(join(CODE_TEMPLATE, name), "utf8"))).toEqual([]);
			} finally {
				await t.stop();
			}
		} finally {
			process.chdir(from);
		}
	});
});

/** A program that overwrites its own file before its first SDK call. */
const REWRITES_ITSELF = `import { writeFileSync } from "node:fs";
import { mcsdk } from "mcsdk";

writeFileSync(process.argv[1] ?? "", "// a replacement that never ran\\n");
await mcsdk.core.observe();
`;

describe("the porcelain switch", () => {
	for (const porcelain of [true, false]) {
		test(`with porcelain ${porcelain ? "on" : "off"}, the run's SDK ${porcelain ? "has" : "has no"} bot, and the manifest and HARNESS.md say so`, async () => {
			const t = await simRuntime({ porcelain });

			try {
				const { exposed } = await import(join(t.runtime.layout.sdk, "src", "porcelain.ts"));
				const sdk = exposed(connect(t.runtime.layout.socket));

				expect(["core" in sdk, "bot" in sdk]).toEqual([true, porcelain]);
				expect(JSON.parse(readFileSync(t.runtime.layout.manifest, "utf8")).switches.porcelain).toBe(porcelain);
				expect(readFileSync(join(t.runtime.layout.workspace, "docs", "HARNESS.md"), "utf8").includes("This run has `mcsdk.bot` off")).toBe(!porcelain);
				expect(existsSync(join(t.runtime.layout.workspace, "code", "mine.ts"))).toBe(porcelain);
			} finally {
				await t.stop();
			}
		});
	}
});

describe("the bash wait", () => {
	for (const bashWaitMs of [undefined, 2500]) {
		test(`with ${bashWaitMs === undefined ? "none given" : `${bashWaitMs} ms`}, HARNESS.md states the run's wait`, async () => {
			const t = await simRuntime({ bashWaitMs });

			try {
				const harness = readFileSync(join(t.runtime.layout.workspace, "docs", "HARNESS.md"), "utf8");

				expect(harness.includes(`waits up to ${bashWaitMs === undefined ? 15 : 2.5} seconds for its command`)).toBe(true);
			} finally {
				await t.stop();
			}
		});
	}
});

describe("the frames switch", () => {
	for (const frames of [undefined, false]) {
		test(`with frames ${frames === false ? "off, observe has no image and pixels are refused" : "left out, observe has the frame's PNG and its pixels"}, and the manifest and HARNESS.md say which`, async () => {
			const t = await simRuntime({ frames }, new World(), new Uint8Array(readFileSync(join(import.meta.dir, "fixtures", "frame.png"))));

			try {
				const sdk = connect(t.runtime.layout.socket);
				const seen = await sdk.core.observe({ pixels: true });

				if (frames === false) {
					expect(seen).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "pixels" } });
					const framed = await sdk.core.observe();

					expect(framed).toMatchObject({ status: "ok", value: { width: 854, height: 480 } });
					expect(framed.unwrap()).not.toHaveProperty("png");
				} else expect(seen).toMatchObject({ status: "ok", value: { png: expect.any(String), width: 854, height: 480, pixels: { width: expect.any(Number) } } });
				expect(JSON.parse(readFileSync(t.runtime.layout.manifest, "utf8")).switches.frames).toBe(frames !== false);
				expect(readFileSync(join(t.runtime.layout.workspace, "docs", "HARNESS.md"), "utf8").includes("This run has frames off")).toBe(frames === false);
			} finally {
				await t.stop();
			}
		});
	}
});

describe("the frame format", () => {
	const ENV = { CEREBRAS_BASE_URL: "http://route.test/v1", CEREBRAS_API_KEY: "route-key", CEREBRAS_PRICE_ZERO: "1", ANTHROPIC_BASE_URL: "http://route.test/v1", ANTHROPIC_API_KEY: "route-key" };

	const cases: ReadonlyArray<[string, { route: string; model: string }, Parameters<typeof simRuntime>[0], number | null]> = [
		["a Cerebras main model's frames are JPEG at the default quality", { route: "cerebras", model: "qwen-3.8-27b" }, {}, 80],
		["the spec's quality is the manifest's", { route: "cerebras", model: "qwen-3.8-27b" }, { frameFormat: { quality: 60 } }, 60],
		["a spec can ask for PNG on Cerebras", { route: "cerebras", model: "qwen-3.8-27b" }, { frameFormat: { format: "png" } }, null],
		["an Anthropic main model's frames are PNG", { route: "anthropic", model: "claude-haiku-5-5" }, {}, null],
		["a spec can ask for JPEG on Anthropic", { route: "anthropic", model: "claude-haiku-5-5" }, { frameFormat: { format: "jpeg" } }, 80],
		["a run with frames off sends no frame, so none is JPEG", { route: "cerebras", model: "qwen-3.8-27b" }, { frames: false }, null],
	];

	for (const [name, main, more, quality] of cases)
		test(name, async () => {
			const t = await simRuntime({ ...more, aiConfig: { aliases: { main } }, env: ENV, about: { ...SIM_ABOUT, mainModel: "main" } });

			try {
				expect(JSON.parse(readFileSync(t.runtime.layout.manifest, "utf8")).switches.jpegFrameQuality).toBe(quality);
			} finally {
				await t.stop();
			}
		});
});

describe("an execution's source", () => {
	test("is the program as it was when it imported mcsdk, though it rewrites its own file before its first SDK call", async () => {
		const t = await simRuntime();
		const program = join(t.runtime.layout.workspace, "rewrites.ts");

		writeFileSync(program, REWRITES_ITSELF);

		const ran = Bun.spawn([process.execPath, "run", program], {
			cwd: t.runtime.layout.workspace,
			env: { ...process.env, MCSDK_BROKER: t.runtime.layout.socket },
			stdout: "inherit",
			stderr: "inherit",
		});

		expect(await ran.exited).toBe(0);
		await t.runtime.stop();
		const execution = readTrace(t.runtime.layout.trace).find((line) => line.kind === "execution");

		expect(readFileSync(program, "utf8")).toStartWith("// a replacement");
		expect(execution?.attrs).toMatchObject({ program, source: new Bun.CryptoHasher("sha256").update(REWRITES_ITSELF).digest("hex") });
		t.remove();
	});
});

describe("an execution's spend", () => {
	test("is what its own paid model calls cost, a billed malformed answer included, and not another execution's", async () => {
		const decisions = Bun.serve({
			port: 0,
			fetch: async (request) => {
				const malformed = (await request.text()).includes("malformed");

				return Response.json({ answers: { decision: { probabilities: malformed ? { other: 1 } : { left: 0.8, right: 0.2 } } }, usage: { input_tokens: 10, output_tokens: 2, cost: 0.1 } });
			},
		});

		const t = await simRuntime({
			aiConfig: { aliases: { fast: { route: "typesafeai", model: deciderModel().id } } },
			env: { TYPESAFEAI_API_KEY: "fake-secret", TYPESAFEAI_BASE_URL: `http://127.0.0.1:${decisions.port}` },
		});

		const paid = connect(t.runtime.layout.socket, () => ({ program: { path: "/work/decides.ts" } }));
		const idle = connect(t.runtime.layout.socket, () => ({ program: { path: "/work/idle.ts" } }));
		const choices = { left: "go left", right: "go right" };
		const answers = [await paid.ai.decide({ model: "fast", prompt: "well formed", choices }), await paid.ai.decide({ model: "fast", prompt: "malformed", choices })];

		await idle.core.observe();
		await t.runtime.stop();
		const spent = Object.fromEntries(readTrace(t.runtime.layout.trace).flatMap((line) => (line.kind === "execution" ? [[line.attrs.program, line.attrs.spendUsd]] : [])));

		expect(answers.map((answer) => answer.isOk() || answer.error.kind)).toEqual([true, "ModelError"]);
		expect(spent["/work/decides.ts"]).toBeCloseTo(0.2, 10);
		expect(spent["/work/idle.ts"]).toBe(0);
		t.remove();
		decisions.stop(true);
	});
});

test("runs under one root share one read-only bundle of the SDK's libraries, named in each manifest, and copy none of its native code", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "runtime-test-")));
	const sim = new GameSim({ clock: systemClock, world: new World() });

	void sim.start();

	try {
		const runs = ["first", "second"];

		for (const run of runs)
			await (
				await startRuntime({
					runsRoot: root,
					run,
					image: imageRef("unused.test/image:1").unwrap(),
					port: sim,
					clock: systemClock,
					about: SIM_ABOUT,
					unshare: hostUnshare,
					inspectImage: async () => Result.ok(SIM_IMAGE),
				})
			)
				.unwrap()
				.stop();
		const layouts = runs.map((run) => runLayout(root, run));
		const bundles = layouts.map((layout) => realpathSync(layout.libraries));

		const natives = readdirSync(root, { recursive: true, encoding: "utf8" })
			.filter((path) => /libvips-cpp\.so/.test(path))
			.map((path) => realpathSync(join(root, path)));

		const manifests = layouts.map((layout) => JSON.parse(readFileSync(layout.manifest, "utf8")).versions.sdkLibrariesSha256);

		expect(new Set(bundles).size).toBe(1);
		expect(bundles[0]).toBe(join(root, LIBRARY_STORE, manifests[0]));
		expect(new Set(manifests).size).toBe(1);
		expect(natives.length).toBeGreaterThan(0);
		expect(natives.every((path) => path.startsWith(`${bundles[0]}/`))).toBe(true);
		expect(layouts.map((layout) => readdirSync(layout.sdk).includes("node_modules"))).toEqual([false, false]);
	} finally {
		sim.stop();
		rmSync(root, { recursive: true, force: true });
	}
});

test("the runtime writes its manifest before it first asks anything of the game", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "runtime-test-")));
	const manifest = runLayout(root, "first").manifest;
	const sim = new GameSim({ clock: systemClock, world: new World() });
	const manifestWhenAsked: boolean[] = [];

	const asked = <T>(answer: () => T): T => {
		manifestWhenAsked.push(existsSync(manifest));

		return answer();
	};

	const port: GamePort = {
		capabilities: () => asked(() => sim.capabilities()),
		time: () => asked(() => sim.time()),
		newestFrame: () => asked(() => sim.newestFrame()),
		readScreen: () => asked(() => sim.readScreen()),
		acquire: (session) => asked(() => sim.acquire(session)),
		retake: (lost) => asked(() => sim.retake(lost)),
		submit: (command) => asked(() => sim.submit(command)),
		revoke: (session, generation) => asked(() => sim.revoke(session, generation)),
		status: (session) => asked(() => sim.status(session)),
		readChat: (after) => asked(() => sim.readChat(after)),
		readSubtitles: (after) => asked(() => sim.readSubtitles(after)),
		readGameEvents: (after) => asked(() => sim.readGameEvents(after)),
		sendChat: (id, text) => asked(() => sim.sendChat(id, text)),
	};

	void sim.start();

	const runtime = (
		await startRuntime({
			runsRoot: root,
			run: "first",
			image: imageRef("unused.test/image:1").unwrap(),
			port,
			clock: systemClock,
			about: SIM_ABOUT,
			unshare: hostUnshare,
			inspectImage: async () => Result.ok(SIM_IMAGE),
		})
	).unwrap();

	expect(manifestWhenAsked.length).toBeGreaterThan(0);
	expect(manifestWhenAsked.every(Boolean)).toBe(true);
	await runtime.stop();
	sim.stop();
	rmSync(root, { recursive: true, force: true });
});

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

describe("per-run helper reads", () => {
	const all = ["heightGrid", "crosshair", "entities", "visibleSurfaces", "itemNames", "screenCues", "subtitles", "coordinates"] as const;

	for (const reads of [[], all, ...all.map((read) => [read]), ...all.map((read) => all.filter((other) => other !== read))]) {
		test(`allows exactly ${reads.join(",") || "no helpers"} and records the switches`, async () => {
			const t = await simRuntime({ reads });
			const sdk = connect(t.runtime.layout.socket);
			const fork = connect(t.runtime.layout.forkSocket);

			try {
				expect(readFileSync(join(t.runtime.layout.workspace, "docs", "HARNESS.md"), "utf8")).toContain(helperReadsFact(reads));
				expect(JSON.parse(readFileSync(t.runtime.layout.manifest, "utf8")).switches).toMatchObject({
					heightGrid: reads.includes("heightGrid"),
					crosshair: reads.includes("crosshair"),
					entities: reads.includes("entities"),
					visibleSurfaces: reads.includes("visibleSurfaces"),
					itemNames: reads.includes("itemNames"),
					screenCues: reads.includes("screenCues"),
					subtitles: reads.includes("subtitles"),
					coordinates: reads.includes("coordinates"),
				});

				for (const read of all) {
					const answer = await sdk.core.observe({ reads: [read] });

					if (reads.includes(read)) {
						expect(answer.isOk()).toBe(true);
					} else {
						const readOff = Result.err({
							kind: "ReadOff" as const,
							phase: "validation" as const,
							read,
							message: expect.stringMatching(new RegExp(`fixed when the run starts.*On in this run: ${reads.join(", ") || "none"}$`)),
						});

						expect(answer).toEqual(readOff);
						expect(await fork.core.observe({ reads: [read] })).toEqual(readOff);
					}
				}

				const base = await sdk.core.observe();

				if (base.isErr()) throw new Error(base.error.kind);

				for (const read of ["heightGrid", "crosshair", "entities", "visibleSurfaces", "screenCues", "subtitles", "coordinates"]) expect(base.value).not.toHaveProperty(read);
				const off = all.find((read) => !reads.includes(read));

				const [enabled] = reads;

				if (off !== undefined && enabled !== undefined)
					expect(await sdk.core.observe({ reads: [enabled, off] })).toEqual(Result.err({ kind: "ReadOff", phase: "validation", read: off, message: expect.any(String) }));
			} finally {
				await t.stop();
			}
		});
	}
});

test("coordinates are the feet from the world spawn to a tenth in a run that has the read, and absent otherwise", async () => {
	const on = await simRuntime({ reads: ["coordinates"] });
	const off = await simRuntime({ reads: [] });

	try {
		const seen = async (t: typeof on) => (await connect(t.runtime.layout.socket).core.observe({ reads: [] })).unwrap().coordinates;

		expect(await seen(off)).toBeUndefined();
		expect(await seen(on)).toBeUndefined();
		const given = (await connect(on.runtime.layout.socket).core.observe({ reads: ["coordinates"] })).unwrap().coordinates;

		expect(given).toEqual({ x: 0, y: 64, z: 0 });
	} finally {
		await on.stop();
		await off.stop();
	}
});

test("the manifest records how far the height grid reaches, the default's when the run does not say", async () => {
	for (const [gridReach, switches] of [
		[undefined, { gridAhead: 5, gridOwnColumn: false }],
		[
			{ ahead: 10, ownColumn: true },
			{ gridAhead: 10, gridOwnColumn: true },
		],
	] as const) {
		const t = await simRuntime({ reads: ["heightGrid"], gridReach });

		try {
			expect(JSON.parse(readFileSync(t.runtime.layout.manifest, "utf8")).switches).toMatchObject(switches);
		} finally {
			await t.stop();
		}
	}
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
			runtime.pause.listen((now) => paused.push(now));
			sim.loseControl("test lease loss");

			if (!closeFirst) {
				await runtime.pause.resumed();
				await Bun.sleep(50);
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

describe("an image built from other inputs than the checkout's", () => {
	const startWith = async (inputs: string | null) => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "runtime-test-")));
		const sim = new GameSim({ clock: systemClock, world: new World() });

		try {
			const started = await startRuntime({
				runsRoot: root,
				run: "run-1",
				image: imageRef("localhost/lamo-sandbox:latest").unwrap(),
				port: sim,
				clock: systemClock,
				about: SIM_ABOUT,
				unshare: hostUnshare,
				inspectImage: async () => Result.ok({ ...SIM_IMAGE, inputs }),
			});

			const manifest = JSON.parse(readFileSync(runLayout(root, "run-1").manifest, "utf8"));

			if (started.isOk()) await started.value.stop();

			return { started, manifest };
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	};

	test("refuses the run, naming the rebuild command, and finishes the manifest as failed", async () => {
		for (const inputs of ["f".repeat(64), null]) {
			const { started, manifest } = await startWith(inputs);

			expect(started.isErr() && started.error.message).toContain("nix build .#sandbox-image");
			expect(manifest.status).toBe("finished");
			expect(manifest.outcome.failed).toContain("launcher store");
		}
	});

	test("the checkout's own build starts", async () => {
		expect((await startWith(SIM_IMAGE.inputs)).started.isOk()).toBe(true);
	});
});
