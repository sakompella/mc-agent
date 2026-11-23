import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Value } from "typebox/value";
import { present } from "../../mcsdk/src/present.ts";
import { systemClock } from "../src/bridge/clock.ts";
import { GameSim } from "./sim/game-sim.ts";
import { World } from "./sim/world.ts";
import { connect, filePapercut } from "../../mcsdk/src/client.ts";
import { startBroker } from "../src/broker.ts";
import { fairState, stateText } from "../../mcsdk/src/state.ts";
import { Game, programmingBridgePort } from "../src/game.ts";
import { BridgePort } from "../src/bridge/bridge-port.ts";
import type { BridgeKey } from "../src/bridge/port.ts";
import { PNG } from "pngjs";
import { ActionOutcomeSchema, parseSandboxRequest, PROTOCOL_VERSION, SANDBOX_KINDS } from "../src/protocol.ts";
import { type Json, openTraceFile } from "../src/trace.ts";
import { asWire, rawConnection, rawExecution, type SimRun, simRun, tempRun } from "./support.ts";

/** One lease of a hold, in milliseconds: the longest the mod keeps keys held without a renewal. */
const LEASE_MS = 250;

/** How far apart the broker's UTC times and the simulator's clock may be, in milliseconds. */
const CLOCK_SLACK_MS = 5;

/** How long to wait for what happens on its own once the broker gets to it, as the test's machine may be loaded; a wait that is met returns at once. */
const LOADED_WAIT_MS = 30_000;

const waitUntil = async (held: () => boolean, ms = 3000): Promise<void> => {
	const until = performance.now() + ms;

	while (!held() && performance.now() < until) await Bun.sleep(5);
	expect(held()).toBe(true);
};

test("programming observe requests the source frame; the controller keeps its default size", async () => {
	const queries: URLSearchParams[] = [];
	const image = new PNG({ width: 854, height: 480 });

	image.data.fill(127);

	const png = PNG.sync.write(image);

	const bridge = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) => {
			const url = new URL(request.url);

			if (url.pathname === "/control/status") return Response.json({ boot: "mod-boot", nowMs: Date.now() });

			if (url.pathname !== "/frame") return new Response("", { status: 404 });
			queries.push(url.searchParams);

			return new Response(png, { headers: { "X-Frame-Id": "73", "X-Captured-At-Ms": String(Date.now()), "X-Age-Ms": "0" } });
		},
	});

	const options = { baseUrl: bridge.url.toString().replace(/\/$/, ""), token: "test", clock: systemClock };
	const run = tempRun("source-frame-");
	const trace = openTraceFile(run.layout.trace, run.layout.workspace).unwrap();
	const game = new Game(programmingBridgePort(options), systemClock);
	const broker = (await startBroker({ run: "source-frame", socketPath: run.layout.socket, runtimeSocketPath: run.layout.runtimeSocket, trace, game, papercut: () => undefined })).unwrap();

	try {
		const sdk = connect(run.layout.socket);
		const seen = await sdk.core.observe({ pixels: true });
		expect(seen.isOk()).toBe(true);

		if (seen.isErr()) throw new Error(seen.error.kind);
		expect(seen.value.frame).toEndWith(":73");
		expect(seen.value.pixels).toMatchObject({ width: 854, height: 480 });
		expect(seen.value.pixels?.rgba).toEqual(new Uint8Array(image.data));
		expect(new Uint8Array(Buffer.from(seen.value.png ?? "", "base64"))).toEqual(new Uint8Array(png));
		expect(queries[0]?.get("size")).toBe("source");
		expect(queries[0]?.has("width")).toBe(false);
		expect(queries[0]?.has("height")).toBe(false);
		const controller = new BridgePort(options);
		expect((await controller.newestFrame()).isOk()).toBe(true);
		expect(queries[1]?.get("width")).toBe("640");
		expect(queries[1]?.get("height")).toBe("360");
		expect(queries[1]?.has("size")).toBe(false);
		await controller.close();
	} finally {
		await broker.stop();
		trace.close();
		run.remove();
		await bridge.stop(true);
	}
});

const drawFields = (tc: hegel.TestCase): Record<string, string | number | boolean | null> =>
	Object.fromEntries(
		tc.draw(gs.arrays(gs.tuples(gs.text({ maxSize: 64 }), gs.oneOf<string | number | boolean | null>(gs.text({ maxSize: 40 }), gs.integers(), gs.booleans(), gs.just(null))), { maxSize: 8 })),
	);

describe("the closed request set", () => {
	test("a request of any kind outside the closed set is refused as unknown, whatever else it carries", () => {
		hegel.test((tc) => {
			const kind = tc.draw(gs.text()).concat("!");
			const parsed = parseSandboxRequest(JSON.stringify({ ...drawFields(tc), id: "1", kind }));

			expect(SANDBOX_KINDS.includes(kind)).toBe(false);
			expect(parsed.isErr() && parsed.error.code).toBe("unknown-kind");
		});
	});

	test("an extra property on any kind is refused, and the refusal points at it", () => {
		hegel.test((tc) => {
			const kind = tc.draw(gs.sampledFrom([...SANDBOX_KINDS]));
			const extra = tc.draw(gs.sampledFrom(["cmd", "argv", "image", "spawn", "position", "facing"]));
			const parsed = parseSandboxRequest(JSON.stringify({ id: "1", kind, [extra]: "x" }));

			expect(parsed.isErr() && parsed.error.code).toBe("bad-request");
		});
	});

	test("a move out of bounds is refused at the field that is out of bounds", () => {
		const refusal = (fields: { durationMs?: number; strafe?: number }) => {
			const parsed = parseSandboxRequest(JSON.stringify({ id: "m", kind: "move", forward: 1, strafe: 0, durationMs: 100, ...fields }));

			return parsed.isErr() ? { code: parsed.error.code, field: parsed.error.field } : null;
		};

		expect(refusal({ durationMs: 0 })).toEqual({ code: "bad-request", field: "/durationMs" });
		expect(refusal({ durationMs: 30_001 })).toEqual({ code: "bad-request", field: "/durationMs" });
		expect(refusal({ strafe: 2 })).toEqual({ code: "bad-request", field: "/strafe" });
		expect(refusal({ durationMs: undefined })).toEqual({ code: "bad-request", field: "/durationMs" });
	});
});

describe("the broker on real sockets, against the game simulator", () => {
	let run: SimRun;

	beforeAll(async () => {
		run = await simRun();
	});

	afterAll(async () => {
		await run.stop();
	});

	test("the sandbox socket is open to the container's uid, the runtime socket only to the host user", () => {
		expect(statSync(run.layout.socket).mode & 0o777).toBe(0o666);
		expect(statSync(run.layout.runtimeSocket).mode & 0o777).toBe(0o600);
	});

	test("before hello only ping is answered; each connection that says hello is an execution of its own, once", async () => {
		const first = rawConnection(run.layout.socket);
		const second = rawConnection(run.layout.socket);

		expect(await first.send({ id: "p", kind: "ping" })).toEqual({ id: "p", ok: true, result: { pong: true } });
		expect(await first.send({ id: "o", kind: "observe" })).toMatchObject({ ok: false, error: { code: "not-bound" } });
		expect(await first.send({ id: "v", kind: "hello", protocol: 1 })).toMatchObject({ ok: false, error: { code: "bad-request", field: "/protocol" } });
		const hello = await first.send({ id: "h", kind: "hello", protocol: PROTOCOL_VERSION, parent: "bash-span", program: { path: "/work/walk.ts", source: "walk()" } });
		const other = await second.send({ id: "h", kind: "hello", protocol: PROTOCOL_VERSION });
		// SAFETY: the broker answers hello with the execution it made.
		const execution = (hello.result as { execution: string }).execution;

		expect(hello).toMatchObject({ ok: true, result: { run: "run-1", execution: expect.stringMatching(/^x-/), protocol: PROTOCOL_VERSION } });
		expect(other).toMatchObject({ ok: true, result: { execution: expect.stringMatching(/^x-/) } });
		expect(other.result).not.toEqual(hello.result);
		expect(await first.send({ id: "h2", kind: "hello", protocol: PROTOCOL_VERSION })).toMatchObject({ ok: false, error: { code: "bad-request" } });
		expect(await first.send({ id: "l", kind: "log", event: "probe.hello", fields: { n: 1 } })).toMatchObject({ ok: true });
		first.socket.end();
		await first.closed;
		await waitUntil(() => run.lines().some((line) => line.kind === "execution" && line.execution === execution));
		expect(run.lines().find((line) => line.kind === "execution" && line.execution === execution)).toMatchObject({
			parent: "bash-span",
			attrs: { program: "/work/walk.ts", endedBy: "hung-up", spendUsd: 0 },
		});
		second.socket.end();
	});

	test("an execution still connected when the run stops ended with the run", async () => {
		const stopping = await simRun();
		const connection = await rawExecution(stopping.layout.socket);

		await stopping.broker.stop();
		await connection.closed;
		expect(stopping.lines().find((line) => line.kind === "execution" && line.execution === connection.execution)?.attrs).toMatchObject({ endedBy: "run-end" });
		await stopping.stop();
	});

	test("repeated refusals close only the offending execution and bound its trace", async () => {
		const connection = await rawExecution(run.layout.socket);
		const other = await rawExecution(run.layout.socket);
		const requests = ["move", "observe", "invalid"];

		for (let i = 0; i < 32; i++) {
			const kind = requests[i % requests.length];
			const fields: Record<string, Json> = kind === "move" ? { forward: 1, strafe: 0, durationMs: 1 } : kind === "observe" ? { reads: ["crosshair"] } : {};

			expect(await connection.send({ id: `refusal-${i}`, kind: kind ?? "invalid", ...fields })).toMatchObject({ ok: false });
		}

		expect(await connection.send({ id: "capped", kind: "ping" })).toMatchObject({ ok: false, error: { code: "busy" } });
		await connection.closed;
		expect(await other.send({ id: "ok", kind: "ping" })).toMatchObject({ ok: true });
		await waitUntil(() => run.lines().some((line) => line.kind === "execution" && line.execution === connection.execution));
		const lines = run.lines().filter((line) => line.execution === connection.execution);

		expect(lines.filter((line) => line.name === "execution.rate-limit")).toHaveLength(1);
		expect(lines.find((line) => line.kind === "execution")?.attrs).toMatchObject({ endedBy: "refusal-limit", requests: 34, refusals: 33 });
		other.socket.end();
	});

	test.each(["log", "game"])("the SDK returns Busy for a rate-limited %s call, then ClientGone", async (kind) => {
		const sdk = await run.control();

		await sdk.core.releaseControl();

		for (let i = 0; i < 32; i++) expect(await sdk.core.move({ forward: 1, strafe: 0, durationMs: 1 })).toMatchObject({ status: "error", error: { kind: "NoControl" } });
		const call = () => (kind === "log" ? sdk.log.info("probe.capped") : sdk.core.move({ forward: 1, strafe: 0, durationMs: 1 }));

		expect(await call()).toEqual(Result.err({ kind: "Busy", phase: "dispatch" }));
		expect(await call()).toEqual(Result.err({ kind: "ClientGone", phase: "dispatch" }));
	});

	test("the refusal window resets without disconnecting the execution", async () => {
		const connection = await rawExecution(run.layout.socket);

		for (let i = 0; i < 32; i++) expect(await connection.send({ id: `refused-${i}`, kind: "invalid" })).toMatchObject({ ok: false });
		await Bun.sleep(1050);
		expect(await connection.send({ id: "after-window", kind: "ping" })).toMatchObject({ ok: true });
		connection.socket.end();
		await connection.closed;
	});

	test("a bash command keeps the newest pending call, omits completed calls, and retains a call at hang-up", async () => {
		const isolated = await simRun();
		const parent = "bash-pending-test";

		isolated.broker.bashCalls.start(parent, 1);
		const connection = await rawExecution(isolated.layout.socket, { parent });
		const other = await rawExecution(isolated.layout.socket, { parent });

		expect(await connection.send({ id: "done", kind: "ping" })).toMatchObject({ ok: true });
		expect(await connection.send({ id: "first", kind: "events.read", cursor: null, waitMs: 500 })).toMatchObject({ ok: true });
		expect(isolated.broker.bashCalls.end(parent)).toBeNull();
		isolated.broker.bashCalls.start(parent, 1);
		const cursor = await connection.send({ id: "head", kind: "events.read", cursor: null });
		// SAFETY: the real broker answers events.read with its current cursor.
		const head = (cursor.result as { cursor: number }).cursor;
		const pending = connection.send({ id: "pending", kind: "events.read", cursor: head, waitMs: 500 });

		await Bun.sleep(20);
		other.socket.write(`${JSON.stringify({ id: "newest", kind: "events.read", cursor: head, waitMs: 500 })}\n`);

		await Bun.sleep(20);
		expect(isolated.broker.bashCalls.end(parent)).toMatchObject({ request: "newest", execution: other.execution });
		isolated.broker.bashCalls.start(parent, 1);
		other.socket.end();
		await other.closed;
		expect(isolated.broker.bashCalls.end(parent)).toMatchObject({ request: "newest", execution: other.execution });
		await pending;
		connection.socket.end();
		await connection.closed;
		await isolated.stop();
	});

	test("execution counters count UTF-8 request and response bytes, including hello", async () => {
		const connection = rawConnection(run.layout.socket);

		const messages: Record<string, Json>[] = [
			{ id: "hello", kind: "hello", protocol: PROTOCOL_VERSION },
			{ id: "log", kind: "log", event: "counter", fields: { text: "雪" } },
			{ id: "refused", kind: "unknown" },
		];

		let responseBytes = 0;
		let execution: unknown;

		for (const message of messages) {
			const response = await connection.send(message);

			if (message.kind === "hello") {
				// SAFETY: the real broker answers a valid hello with its execution id.
				execution = (response.result as { execution: string }).execution;
			}

			responseBytes += Buffer.byteLength(JSON.stringify(response)) + 1;
		}

		connection.socket.end();
		await connection.closed;
		await waitUntil(() => run.lines().some((line) => line.kind === "execution" && line.execution === execution));
		expect(run.lines().find((line) => line.kind === "execution" && line.execution === execution)?.attrs).toMatchObject({
			requests: 3,
			refusals: 1,
			requestBytes: messages.reduce((bytes, message) => bytes + Buffer.byteLength(JSON.stringify(message)) + 1, 0),
			responseBytes,
		});
	});

	test("observe gives the newest frame and the screen; a helper read is off", async () => {
		const sdk = await run.control();
		const seen = await sdk.core.observe();

		expect(seen.isOk() && seen.value.screen).toEqual({ id: expect.any(Number), kind: "game" });
		expect(
			seen.isOk() &&
				Buffer.from(seen.value.png ?? "", "base64")
					.subarray(1, 4)
					.toString(),
		).toBe("PNG");
		expect(await sdk.core.observe({ reads: ["crosshair"] })).toEqual(
			Result.err({ kind: "ReadOff", phase: "validation", read: "crosshair", message: expect.stringMatching(/fixed when the run starts.*On in this run: none$/) }),
		);
	});

	test("state is what the newest frame shows a player, as the builder makes it from that observation, with its text; it needs no control", async () => {
		const sdk = connect(run.layout.socket);
		const dump = (await sdk.core.state()).unwrap("state");
		const seen = (await sdk.core.observe()).unwrap("observe");

		expect(dump.state).toEqual(fairState(seen));
		expect(dump.text).toBe(stateText(dump.state));
		expect(dump.text).toStartWith("screen game; health 20/20");
	});

	test("a move holds forward, strafe and sprint together until its duration ends, then lets go", async () => {
		const sdk = await run.control();
		const moved = sdk.core.move({ forward: 1, strafe: 1, gait: "sprint", durationMs: 600 });

		await Bun.sleep(300);
		expect([...run.sim.heldKeys].sort()).toEqual(["forward", "right", "sprint"]);
		expect(await moved).toMatchObject({ status: "ok", value: { ended: "duration" } });
		await Bun.sleep(100);
		expect(run.sim.heldKeys).toEqual([]);
	});

	test("a move with jump and no direction holds jump alone", async () => {
		const sdk = await run.control();
		const moved = sdk.core.move({ forward: 0, strafe: 0, jump: true, durationMs: 400 });

		await Bun.sleep(200);
		expect(run.sim.heldKeys).toEqual(["jump"]);
		expect(await moved).toMatchObject({ status: "ok", value: { ended: "duration" } });
		await Bun.sleep(100);
		expect(run.sim.heldKeys).toEqual([]);
	});

	test("a move with jump holds jump with exactly the keys of its direction and gait, for all 27 combinations", async () => {
		const sdk = await run.control();
		const axes = [-1, 0, 1] as const;
		const gaits = ["walk", "sprint", "sneak"] as const;

		const heldFor = (forward: -1 | 0 | 1, strafe: -1 | 0 | 1, gait: (typeof gaits)[number]): BridgeKey[] => {
			const keys: BridgeKey[] = ["jump"];

			if (forward === 1) keys.push("forward");

			if (forward === -1) keys.push("back");

			if (strafe === 1) keys.push("right");

			if (strafe === -1) keys.push("left");

			if (gait !== "walk") keys.push(gait);

			return keys.sort();
		};

		for (const forward of axes)
			for (const strafe of axes)
				for (const gait of gaits) {
					const moved = sdk.core.move({ forward, strafe, gait, jump: true, durationMs: 5000 });

					if (gait === "sprint" && forward !== 1) {
						expect(await moved).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "gait" } });
						continue;
					}

					await waitUntil(() => run.sim.heldKeys.includes("jump"));
					expect([...run.sim.heldKeys].sort()).toEqual(heldFor(forward, strafe, gait));
					await sdk.core.stop();
					await waitUntil(() => run.sim.heldKeys.length === 0);
					await moved;
				}
	}, 60_000);

	test("bad arguments come back as BadArgument at their field", async () => {
		const sdk = await run.control();

		expect(await sdk.core.move({ forward: 0, strafe: 1, gait: "sprint", durationMs: 100 })).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "gait" } });
		expect(await sdk.core.move({ forward: 1, strafe: 0, durationMs: 0 })).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "durationMs" } });
		expect(await sdk.core.look({ yaw: 200, pitch: 0 })).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "yaw" } });
		expect(await sdk.core.aim({ yaw: 0, pitch: 91 })).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "pitch" } });
	});

	test("a look's result is the turn the client made, so a pitch stopped at straight down shows as less than asked", async () => {
		const sdk = await run.control();

		await sdk.core.look({ yaw: 0, pitch: 90 });
		await sdk.core.look({ yaw: 0, pitch: 90 });
		expect(await sdk.core.look({ yaw: 10, pitch: 45 })).toMatchObject({ status: "ok", value: { turn: { yaw: 10, pitch: 0 } } });
		expect(await sdk.core.look({ yaw: -20, pitch: -30 })).toMatchObject({ status: "ok", value: { turn: { yaw: -20, pitch: -30 } } });
	});

	test("an observation's camera is where the looks pointed it, its yaw kept within one turn", async () => {
		const sdk = await run.control();

		const camera = async () => {
			await Bun.sleep(100);
			const seen = (await sdk.core.observe()).unwrap("observe").camera;

			if (seen === undefined) throw new Error("the observation has no camera");

			return seen;
		};

		const withinOneTurn = (yaw: number) => ((((yaw + 180) % 360) + 360) % 360) - 180;
		const before = await camera();

		await sdk.core.look({ yaw: 170, pitch: -20 });
		await sdk.core.look({ yaw: 170, pitch: 0 });
		const after = await camera();

		expect(after.pitch).toBeCloseTo(Math.max(-90, before.pitch - 20));
		expect(after.yaw).toBeCloseTo(withinOneTurn(before.yaw + 340));
	});

	test("property: an aim points the observed camera at its target to a tenth of a degree from wherever it pointed, turning the shorter way round", async () => {
		const sdk = await run.control();
		const gap = (a: number, b: number) => Math.abs(((((a - b + 180) % 360) + 360) % 360) - 180);

		const camera = async () => {
			await Bun.sleep(80);
			const seen = (await sdk.core.observe()).unwrap("observe").camera;

			if (seen === undefined) throw new Error("the observation has no camera");

			return seen;
		};

		await hegel.testAsync(
			async (tc) => {
				const angle = (max: number) => tc.draw(gs.floats({ minValue: -max, maxValue: max }));

				await sdk.core.look({ yaw: angle(180), pitch: angle(90) });
				const target = { yaw: angle(3600), pitch: angle(90) };
				const turn = (await sdk.core.aim(target)).unwrap("aim").turn;
				const seen = await camera();

				expect(gap(seen.yaw, target.yaw)).toBeLessThanOrEqual(0.1);
				expect(Math.abs(seen.pitch - target.pitch)).toBeLessThanOrEqual(0.1);
				expect(Math.abs(turn?.yaw ?? Number.NaN)).toBeLessThanOrEqual(180);
			},
			{ testCases: 25 },
		);
	}, 60_000);

	test("property: the moves' summed displacements and the in-block parts of two observations recover where the player went, to a hundredth", async () => {
		const sdk = await run.control();
		const hundredths = (blocks: number) => Math.round(blocks * 100);

		const settled = async () => {
			await Bun.sleep(120);
			const seen = (await sdk.core.observe()).unwrap("observe").inBlock;

			if (seen === undefined) throw new Error("the observation has no in-block position");

			return { inBlock: seen, feet: run.world.feet };
		};

		const recovered = (summed: number, from: number, to: number) => {
			const part = hundredths(to) - hundredths(from);

			return Math.round((hundredths(summed) - part) / 100) * 100 + part;
		};

		await hegel.testAsync(
			async (tc) => {
				const start = await settled();
				const moved = { dx: 0, dy: 0, dz: 0 };

				const add = async (outcome: Awaited<ReturnType<typeof sdk.core.move>>) => {
					const step = (await outcome.unwrap("move").settled).unwrap("settled").moved;

					if (step === undefined) throw new Error("the move reported no displacement");
					moved.dx += step.dx;
					moved.dz += step.dz;
					moved.dy += step.dy;
				};

				for (let i = tc.draw(gs.integers({ minValue: 1, maxValue: 3 })); i > 0; i--) {
					await sdk.core.look({ yaw: tc.draw(gs.integers({ minValue: -180, maxValue: 180 })), pitch: 0 });

					const move = {
						forward: tc.draw(gs.sampledFrom([-1, 0, 1] as const)),
						strafe: tc.draw(gs.sampledFrom([-1, 0, 1] as const)),
						durationMs: tc.draw(gs.integers({ minValue: 100, maxValue: 400 })),
					};

					if (tc.draw(gs.booleans())) {
						const replaced = sdk.core.move({ ...move, durationMs: 5000 });

						await Bun.sleep(move.durationMs);
						const next = sdk.core.move(move);

						await add(await replaced);
						await add(await next);
					} else await add(await sdk.core.move(move));
				}

				const end = await settled();
				expect(recovered(moved.dx, start.inBlock.x, end.inBlock.x)).toBe(hundredths(end.feet.x) - hundredths(start.feet.x));
				expect(recovered(moved.dy, start.inBlock.y, end.inBlock.y)).toBe(hundredths(end.feet.y) - hundredths(start.feet.y));
				expect(recovered(moved.dz, start.inBlock.z, end.inBlock.z)).toBe(hundredths(end.feet.z) - hundredths(start.feet.z));
			},
			{ testCases: 6 },
		);
	}, 90_000);

	test("look and say are applied; a newer move replaces the running one, and stop ends it as stopped", async () => {
		const sdk = await run.control();
		const looks = run.sim.applied.filter((a) => a.kind === "look").length;

		expect(await sdk.core.look({ yaw: 30, pitch: -5 })).toMatchObject({ status: "ok", value: { command: expect.any(String) } });
		expect(run.sim.applied.filter((a) => a.kind === "look").length).toBe(looks + 1);
		expect(await sdk.core.say("hello from a program")).toMatchObject({ status: "ok" });
		expect(run.sim.chat.sent.at(-1)?.text).toBe("hello from a program");

		const first = sdk.core.move({ forward: 1, strafe: 0, durationMs: 5000 });

		await Bun.sleep(300);
		const second = sdk.core.move({ forward: -1, strafe: 0, durationMs: 5000 });

		expect(await first).toMatchObject({ status: "ok", value: { ended: "replaced" } });
		await Bun.sleep(300);
		expect(run.sim.heldKeys).toEqual(["back"]);
		expect(await sdk.core.stop()).toMatchObject({ status: "ok" });
		expect(await second).toMatchObject({ status: "ok", value: { ended: "stopped" } });
		expect(run.sim.heldKeys).toEqual([]);
	});

	test("a new execution has no control until it takes it; control.status says which one holds it", async () => {
		const sdk = connect(run.layout.socket);

		expect(await sdk.core.control.status()).toEqual(Result.ok({ held: false }));
		expect(await sdk.core.look({ yaw: 10, pitch: 0 })).toEqual(
			Result.err({ kind: "NoControl", phase: "ownership", message: expect.stringMatching(/Each process.*takeControl.*ends when the process ends/) }),
		);
		const holder = await run.control();

		expect(await holder.core.control.status()).toEqual(Result.ok({ held: true }));
		expect(await sdk.core.control.status()).toEqual(Result.ok({ held: false }));
	});

	test("a program that asked for onPreempted return gets the Preempted error as an Err, and its NoControl stays for a program that let go itself", async () => {
		const handler = connect(run.layout.socket);
		const quitter = connect(run.layout.socket);
		const taker = connect(run.layout.socket);

		await handler.core.takeControl({ onPreempted: "return" });
		await quitter.core.takeControl();
		await quitter.core.releaseControl();
		await taker.core.takeControl();

		expect(await handler.core.look({ yaw: 10, pitch: 0 })).toEqual(
			Result.err({ kind: "Preempted", phase: "ownership", by: expect.stringMatching(/^x-/), at: expect.stringMatching(/^\d{4}-/), message: expect.stringContaining("control was taken by") }),
		);
		expect(await quitter.core.look({ yaw: 10, pitch: 0 })).toMatchObject({ status: "error", error: { kind: "NoControl" } });
		await handler.core.takeControl();
		expect(await handler.core.look({ yaw: 10, pitch: 0 })).toMatchObject({ status: "ok" });
		expect(await taker.core.send({ kind: "look", yaw: 10, pitch: 0 })).toMatchObject({ status: "error", error: { code: "preempted", by: expect.stringMatching(/^x-/) } });
	});

	test("send answers any request kind as the broker answers it: a result, a game action's outcome as JSON, or a refusal", async () => {
		const holder = await run.control();
		const other = connect(run.layout.socket);

		expect(await holder.core.send({ kind: "ping" })).toEqual(Result.ok({ pong: true }));
		expect(await holder.core.send({ kind: "control.status" })).toEqual(Result.ok({ held: true }));
		expect(await holder.core.send({ kind: "look", yaw: 10, pitch: 0 })).toMatchObject({ status: "ok", value: { ok: true, value: { command: expect.any(String) } } });
		expect(await holder.core.send({ kind: "look", yaw: 999, pitch: 0 })).toMatchObject({ status: "error", error: { code: "bad-request", field: "/yaw" } });
		expect(await holder.core.send({ kind: "hello", protocol: PROTOCOL_VERSION })).toMatchObject({ status: "error", error: { code: "bad-request" } });
		expect(await other.core.send({ kind: "look", yaw: 10, pitch: 0 })).toMatchObject({ status: "error", error: { code: "no-control" } });
		expect(await other.core.send({ kind: "ai.generate", model: "haiku", prompt: "hello" })).toMatchObject({ status: "error", error: { code: "unknown-alias" } });
	});

	test("chat needs no control", async () => {
		await run.control();
		const sdk = connect(run.layout.socket);

		expect(await sdk.core.say("said without control")).toMatchObject({ status: "ok" });
		expect(run.sim.chat.sent.at(-1)?.text).toBe("said without control");
	});

	test("property: a papercut's stamp is the broker's, whatever parent its execution claims; the claim is recorded apart, needs no control, and a report out of its bounds is BadArgument", async () => {
		const report = { summary: "walk has no way to say how far", expected: "a distance", happened: "only Applied" };

		await hegel.testAsync(
			async (tc) => {
				const claimed = tc.draw(gs.optional(gs.text({ alphabet: "abcdef-0123456789", minSize: 1, maxSize: 64 })));
				const before = run.papercuts.length;

				expect(await filePapercut(run.layout.socket, claimed === null ? {} : { parent: claimed }, report)).toEqual(Result.ok({ recorded: true }));
				const filed = run.papercuts.at(-1);

				const traced = run
					.lines()
					.filter((line) => line.kind === "papercut")
					.at(-1);

				const execution = run.lines().find((line) => line.name === "hello" && line.execution === filed?.stamp.execution);

				expect(run.papercuts.length).toBe(before + 1);
				expect(filed).toEqual({ report, stamp: { execution: expect.stringMatching(/^x-/), span: traced?.span ?? "", phase: "play" }, claimed: { parent: claimed ?? null } });
				expect(traced).toMatchObject({ execution: filed?.stamp.execution, parent: execution?.parent, status: "ok", attrs: { summary: report.summary } });
				expect(execution?.attrs.claimedParent).toBe(claimed ?? null);
			},
			{ testCases: 20 },
		);
		expect(await filePapercut(run.layout.socket, {}, { ...report, summary: "x".repeat(501) })).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "summary" } });
	});

	test("a take preempts the holder: its hold is cancelled, its next action ends the program with an error naming the taker, and the take names it", async () => {
		const older = await run.control();
		const held = older.core.move({ forward: 1, strafe: 0, durationMs: 5000 });

		await Bun.sleep(300);
		const newer = connect(run.layout.socket);

		expect(await newer.core.takeControl()).toEqual(Result.ok({ held: true }));
		expect(await held).toEqual(Result.err({ kind: "Cancelled", phase: "ownership", reason: "preempted" }));
		expect(older.core.look({ yaw: 10, pitch: 0 })).rejects.toThrow(/control was taken by x-[0-9a-f]+ \(execution x-[0-9a-f]+\) at \d{4}-.*; this program has no control/);
		expect(await newer.core.look({ yaw: 10, pitch: 0 })).toMatchObject({ status: "ok" });
		const take = run.lines().findLast((line) => line.name === "control.take");

		expect(take?.attrs.previous).toEqual(expect.stringMatching(/^x-/));
		expect(take?.attrs.previous).not.toBe(take?.execution);
	});

	test("a Preempted message names the bash command that started the program that took control, and the thrown error says what to do", async () => {
		const older = await run.control();

		run.broker.bashCalls.start("span-of-bash-7", 7);
		const newer = connect(run.layout.socket, () => ({ parent: "span-of-bash-7" }));

		await newer.core.takeControl();
		const refused = older.core.look({ yaw: 10, pitch: 0 });

		expect(refused).rejects.toThrow(
			/control was taken by x-[0-9a-f]+ \(bash 7, execution x-[0-9a-f]+\) at \d{4}-.*; this program has no control\. A program that calls takeControl\(\) ends the one that holds control/,
		);
		expect(refused).rejects.not.toThrow(/onPreempted/);
	});

	test("a release lets go of the holder's keys at once and leaves no one in control; a release by another execution changes nothing", async () => {
		const holder = await run.control();
		const other = connect(run.layout.socket);
		const held = holder.core.move({ forward: 1, strafe: 0, durationMs: 5000 });

		await Bun.sleep(300);
		expect(run.sim.heldKeys).toEqual(["forward"]);
		expect(await other.core.releaseControl()).toEqual(Result.ok({ held: false }));
		expect(run.sim.heldKeys).toEqual(["forward"]);
		expect(await holder.core.releaseControl()).toEqual(Result.ok({ held: false }));
		expect(run.sim.heldKeys).toEqual([]);
		expect(await held).toMatchObject({ status: "error", error: { kind: "Cancelled" } });
		expect(await holder.core.control.status()).toEqual(Result.ok({ held: false }));
	});

	test("a program that dies mid-move lets go of the keys within one lease, and its execution ends", async () => {
		const program = await rawExecution(run.layout.socket);

		await program.send({ id: "t", kind: "control.take" });
		program.socket.write(`${JSON.stringify({ id: "m", kind: "move", forward: 1, strafe: 0, durationMs: 8000 })}\n`);
		await Bun.sleep(400);
		expect(run.sim.heldKeys).toEqual(["forward"]);
		const diedAt = performance.now();

		program.socket.destroy();

		while (run.sim.heldKeys.length > 0 && performance.now() - diedAt < 2000) await Bun.sleep(5);
		expect(performance.now() - diedAt).toBeLessThan(250 + 100);
		await waitUntil(() => run.lines().some((line) => line.kind === "execution" && line.execution === program.execution));
	});

	test("property: for any takes, releases, hang-ups and moves in flight, the newest taker still connected holds control, and no input of an execution applies after it lost control", async () => {
		type Step = { kind: "take" | "release" | "hang-up" | "move"; who: number; gapMs: number };

		const step = gs
			.tuples(gs.sampledFrom<Step["kind"]>(["take", "take", "release", "hang-up", "move", "move"]), gs.integers({ minValue: 0, maxValue: 2 }), gs.integers({ minValue: 0, maxValue: 40 }))
			.map(([kind, who, gapMs]): Step => ({ kind, who, gapMs }));

		let asked = 0;

		await hegel.testAsync(
			async (tc) => {
				const steps = tc.draw(gs.arrays(step, { minSize: 1, maxSize: 10 }));
				const programs = await Promise.all([0, 1, 2].map(() => rawExecution(run.layout.socket)));
				const gone = new Set<number>();
				let holder: number | null = null;
				// Control changes as the simulator's applied inputs saw them: how many it had applied when an execution lost control, or was about to take it back. No clock is compared, so load does not matter.
				const changes: { who: number; applied: number; kind: "lost" | "regained" }[] = [];
				const lose = (who: number) => changes.push({ who, applied: run.sim.applied.length, kind: "lost" });

				for (const { kind, who, gapMs } of steps) {
					const program = programs[who];

					if (program === undefined || gone.has(who)) continue;

					if (kind === "hang-up") {
						program.socket.destroy();
						gone.add(who);

						if (holder === who) holder = null;
					} else if (kind === "move") void program.send({ id: `m${++asked}`, kind: "move", forward: 1, strafe: 0, durationMs: 200 });
					else if (kind === "take") {
						changes.push({ who, applied: run.sim.applied.length, kind: "regained" });
						await program.send({ id: `c${++asked}`, kind: "control.take" });

						if (holder !== null && holder !== who) lose(holder);
						holder = who;
					} else {
						await program.send({ id: `c${++asked}`, kind: "control.release" });

						if (holder === who) {
							lose(who);
							holder = null;
						}
					}

					await Bun.sleep(gapMs);
				}

				const ended = (who: number) => run.lines().some((line) => line.kind === "execution" && line.execution === programs[who]?.execution);

				await waitUntil(() => [...gone].every(ended), LOADED_WAIT_MS);

				for (const who of gone) lose(who);
				const live = [0, 1, 2].filter((who) => !gone.has(who));
				// SAFETY: the broker answers control.status with whether the execution holds control.
				const held = await Promise.all(live.map(async (who) => ((await programs[who]?.send({ id: `s${++asked}`, kind: "control.status" }))?.result as { held: boolean } | undefined)?.held));

				expect(held).toEqual(live.map((who) => who === holder));

				for (const program of programs) program.socket.destroy();
				await Promise.all(programs.map((program) => program.closed));
				await waitUntil(() => programs.every((_, who) => ended(who)), LOADED_WAIT_MS);

				for (const who of live) lose(who);
				await Bun.sleep(LEASE_MS);

				for (const [who, { execution }] of programs.entries()) {
					const mine = changes.filter((change) => change.who === who);

					const appliedAt = run.sim.applied.flatMap((input, index) => (input.commandId.startsWith(`${execution}.`) ? [index] : []));

					for (const [at, change] of mine.entries()) {
						if (change.kind !== "lost") continue;
						const regained = mine.slice(at + 1).find((later) => later.kind === "regained")?.applied ?? Number.POSITIVE_INFINITY;

						expect(appliedAt.filter((index) => index >= change.applied && index < regained)).toEqual([]);
					}
				}
			},
			{ testCases: 15 },
		);
	}, 120_000);

	test("a broker that cannot be reached is ClientGone, not a throw", async () => {
		const sdk = connect(join(run.root, "no-broker.sock"));

		expect(await sdk.core.observe()).toEqual(Result.err({ kind: "ClientGone", phase: "dispatch" }));
		expect(await sdk.core.look({ yaw: 1, pitch: 0 })).toEqual(Result.err({ kind: "ClientGone", phase: "dispatch" }));
	});

	test("a broker that refuses hello speaks another protocol, and every call throws", async () => {
		const path = join(run.root, "other-protocol.sock");

		const other = createServer((socket) =>
			socket.on("data", () => socket.write(`${JSON.stringify({ id: "r1", ok: false, error: { code: "bad-request", message: "this broker speaks protocol 9" } })}\n`)),
		);

		await new Promise<void>((listening) => other.listen(path, listening));
		await expect(connect(path).core.observe()).rejects.toThrow("protocol 9");
		other.close();
	});

	test("property: whatever a program sends, no game-action result carries a field outside its closed schema", async () => {
		const sdk = await run.control();
		const axis = gs.sampledFrom<-1 | 0 | 1>([-1, 0, 1]);

		await hegel.testAsync(
			async (tc) => {
				const calls = tc.draw(
					gs.arrays(
						gs.oneOf(
							gs.tuples(axis, axis, gs.sampledFrom<"walk" | "sprint" | "sneak">(["walk", "sprint", "sneak"]), gs.booleans(), gs.integers({ minValue: 1, maxValue: 300 })).map(
								([forward, strafe, gait, jump, durationMs]) =>
									() =>
										sdk.core.move({ forward, strafe, gait, jump, durationMs }),
							),
							gs.tuples(gs.floats({ minValue: -180, maxValue: 180 }), gs.floats({ minValue: -90, maxValue: 90 })).map(
								([yaw, pitch]) =>
									() =>
										sdk.core.look({ yaw, pitch }),
							),
							gs
								.text({ alphabet: "abc xyz", minSize: 1, maxSize: 20 })
								.filter((text) => text.trim() !== "")
								.map((text) => () => sdk.core.say(text)),
							gs.just(() => sdk.core.stop()),
						),
						{ minSize: 1, maxSize: 4 },
					),
				);

				for (const result of await Promise.all(calls.map((call) => call()))) expect(Value.Check(ActionOutcomeSchema, asWire(result))).toBe(true);
			},
			{ testCases: 15 },
		);
	}, 60_000);

	test("every request is one trace line; game actions hang under their execution's span", async () => {
		const sdk = await run.control();

		await sdk.core.look({ yaw: 5, pitch: 0 });
		const lines = run.lines();
		const spans = new Map(lines.map((line) => [line.span, line]));
		const actions = lines.filter((line) => line.kind === "game-action");

		expect(actions.length).toBeGreaterThan(0);
		expect(new Set(lines.map((line) => line.span)).size).toBe(lines.length);
		expect(lines.every((line) => line.run === "run-1")).toBe(true);
		expect(actions.every((line) => line.parent !== null && line.execution !== null)).toBe(true);
		expect(lines.filter((line) => line.kind === "log" && line.name === "probe.hello")).toHaveLength(1);
		expect(lines.filter((line) => line.kind === "execution").every((line) => line.parent === null || line.parent === "bash-span")).toBe(true);
		expect(spans.size).toBe(lines.length);
	});

	test("a broker stopped while an action waits for its first frame still traces the action and its execution", async () => {
		const isolated = await simRun();
		const program = await rawExecution(isolated.layout.socket);

		await program.send({ id: "take", kind: "control.take" });
		isolated.sim.faults.stallMode = "frozen";
		isolated.sim.faults.stallFramesUntil = Number.POSITIVE_INFINITY;
		expect(await program.send({ id: "look", kind: "look", yaw: 5, pitch: 0 })).toMatchObject({ ok: true });
		program.socket.end();
		await program.closed;
		await isolated.broker.stop();
		const lines = isolated.lines();

		expect(lines.find((line) => line.kind === "game-action" && line.name === "look")?.attrs["latency"]).toMatchObject({ firstFrame: null });
		expect(lines.some((line) => line.kind === "execution" && line.execution === program.execution)).toBe(true);
		await isolated.stop();
	});

	test("an action's trace line has when it went through each stage, in order, and an observation's when its frame was captured", async () => {
		const sdk = await run.control();
		const ms = (stamp: string) => Date.parse(stamp);

		await sdk.core.move({ forward: 1, strafe: 0, durationMs: 120 });
		const looked = (await sdk.core.look({ yaw: 5, pitch: 0 })).unwrap("look");
		const observed = (await sdk.core.observe()).unwrap("observe");

		await waitUntil(() => run.lines().some((line) => line.kind === "game-action" && line.attrs.command === looked.command));
		const lines = run.lines();
		const [move, look] = (["move", "look"] as const).map((name) => lines.findLast((line) => line.kind === "game-action" && line.name === name));

		for (const line of [move, look]) {
			if (line === undefined) throw new Error("no trace line of the action");

			// SAFETY: an applied action's line carries the request's sentAt and the stages, all known against the simulator.
			const { sentAt, latency } = line.attrs as {
				sentAt: number;
				latency: { bridgeSentAt: number; modReceivedAt: number; appliedAt: number; firstFrame: { frame: string; at: number }; fps: number; tickIntervalMs: number };
			};

			const stages = [sentAt, ms(line.start), latency.bridgeSentAt, latency.modReceivedAt, latency.appliedAt, latency.firstFrame.at];

			expect(stages.every((at, i) => i === 0 || at >= (stages[i - 1] ?? 0) - CLOCK_SLACK_MS)).toBe(true);
			expect(latency.firstFrame.frame).toMatch(/:\d+$/);
			expect(latency).toMatchObject({ fps: 20, tickIntervalMs: 50 });
		}

		const observation = lines.findLast((line) => line.kind === "observation" && line.attrs.frame === observed.frame);

		expect(Number(observation?.attrs.frameCapturedAt)).toBeLessThanOrEqual(ms(observation?.end ?? "") + CLOCK_SLACK_MS);
		expect(Number(observation?.attrs.sentAt)).toBeLessThanOrEqual(ms(observation?.start ?? "") + CLOCK_SLACK_MS);
	});
});

describe("the broker's sockets", () => {
	test("a long line is refused and the connection closed; a bad line does not stop the next", async () => {
		const run = await simRun();
		const program = rawConnection(run.layout.socket);

		expect(await program.send({ id: "x", kind: "ping", pad: "x" })).toMatchObject({ ok: false, error: { code: "bad-request", field: "/pad" } });
		program.socket.write("not json\n");
		expect(await program.send({ id: "y", kind: "ping" })).toMatchObject({ ok: true });
		await program.send({ id: "h", kind: "hello", protocol: PROTOCOL_VERSION });
		program.socket.write(`${"x".repeat(70_000)}\n`);
		await program.closed;
		const refusals = run.lines().filter((line) => line.status === "refused" && line.attrs.code === "too-large");

		expect(refusals).toHaveLength(1);
		expect(refusals[0]?.parent).not.toBeNull();
		expect(readFileSync(run.layout.trace, "utf8")).not.toContain("x".repeat(100));
		await run.stop();
	});

	test("a socket directory open to group or others is refused", async () => {
		const run = tempRun("broker-open-");
		const open = join(run.root, "open");

		mkdirSync(open);
		chmodSync(open, 0o755);
		const trace = openTraceFile(run.layout.trace, run.layout.workspace).unwrap();
		const game = new Game(new GameSim({ clock: systemClock, world: new World() }), systemClock);
		const started = await startBroker({ run: "r", socketPath: join(open, "broker.sock"), runtimeSocketPath: run.layout.runtimeSocket, trace, game, papercut: () => undefined });

		expect(started.isErr()).toBe(true);
		trace.close();
		run.remove();
	});
});

describe("per-run log quotas", () => {
	test("logs and runtime spans share a record cap across executions, without blocking other requests", async () => {
		const run = await simRun();
		const first = rawConnection(run.layout.socket);
		const second = rawConnection(run.layout.socket);
		const runtime = rawConnection(run.layout.runtimeSocket);
		const line = { execution: null, span: "submitted", parent: null, kind: "tool-call", name: "submitted", start: "t", end: "t", status: "ok", attrs: {} };

		try {
			for (const connection of [first, second]) expect(await connection.send({ id: "hello", kind: "hello", protocol: PROTOCOL_VERSION })).toMatchObject({ ok: true });

			for (let batch = 0; batch < 100; batch += 1) {
				const answers = await Promise.all(
					Array.from({ length: 100 }, (_, offset) => {
						const index = batch * 100 + offset;
						const id = `record${index}`;

						return index % 2 === 0 ? runtime.send({ id, kind: "trace.write", line }) : (index % 4 === 1 ? first : second).send({ id, kind: "log", event: "quota.record" });
					}),
				);

				expect(answers.every((answer) => answer.ok)).toBe(true);
			}

			expect(await first.send({ id: "over-log", kind: "log", event: "quota.over" })).toMatchObject({ ok: false, error: { code: "quota" } });
			expect(await runtime.send({ id: "over-span", kind: "trace.write", line })).toMatchObject({ ok: false, error: { code: "quota" } });
			expect(await second.send({ id: "ping", kind: "ping" })).toMatchObject({ ok: true });
			expect(run.lines().filter((entry) => entry.kind === "log" || entry.kind === "tool-call")).toHaveLength(10_000);
			expect(
				run
					.lines()
					.filter((entry) => entry.status === "refused")
					.map((entry) => entry.attrs.code),
			).toEqual(["quota", "quota"]);
		} finally {
			for (const connection of [first, second, runtime]) connection.socket.destroy();
			await run.stop();
		}

		const fresh = await simRun();
		const connection = rawConnection(fresh.layout.socket);

		try {
			await connection.send({ id: "hello", kind: "hello", protocol: PROTOCOL_VERSION });
			expect(await connection.send({ id: "log", kind: "log", event: "fresh.run" })).toMatchObject({ ok: true });
		} finally {
			connection.socket.destroy();
			await fresh.stop();
		}
	}, 30_000);

	test("log text is capped at 50 MB of UTF-8 JSON, accepts the exact boundary and never stores refused content", async () => {
		const run = await simRun();
		const connection = rawConnection(run.layout.socket);
		const event = "quota.bytes";
		const fields = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`f${index}`, "界".repeat(4096)]));
		const bytes = Buffer.byteLength(JSON.stringify({ level: "info", event, fields }), "utf8");
		const count = Math.floor(50_000_000 / bytes);

		try {
			await connection.send({ id: "hello", kind: "hello", protocol: PROTOCOL_VERSION });

			for (let index = 0; index < count; index += 1) expect(await connection.send({ id: `bytes${index}`, kind: "log", event, fields })).toMatchObject({ ok: true });
			expect(await connection.send({ id: "too-much", kind: "log", event, fields })).toMatchObject({ ok: false, error: { code: "quota" } });

			const remaining = 50_000_000 - count * bytes;
			const tail: Record<string, string> = {};

			while (Buffer.byteLength(JSON.stringify({ level: "info", event, fields: tail }), "utf8") < remaining) {
				const key = `f${Object.keys(tail).length}`;

				tail[key] = "";
				const available = remaining - Buffer.byteLength(JSON.stringify({ level: "info", event, fields: tail }), "utf8");

				tail[key] = "x".repeat(Math.min(4096, available));
			}

			expect(Buffer.byteLength(JSON.stringify({ level: "info", event, fields: tail }), "utf8")).toBe(remaining);
			expect(await connection.send({ id: "exact", kind: "log", event, fields: tail })).toMatchObject({ ok: true });
			expect(await connection.send({ id: "past", kind: "log", event: "must.not.persist", fields: { text: "refused-secret-marker" } })).toMatchObject({ ok: false, error: { code: "quota" } });
			const recorded = readFileSync(run.layout.trace, "utf8");

			expect(recorded).not.toContain("refused-secret-marker");
			expect(recorded.split('"kind":"log"').length - 1).toBe(count + 1);
		} finally {
			connection.socket.destroy();
			await run.stop();
		}
	}, 30_000);
});

describe("the trace file", () => {
	test("a symlink at the trace path is refused, and what it points to is left alone", () => {
		const run = tempRun("trace-");
		const target = join(run.root, "target");

		writeFileSync(target, "kept\n");
		symlinkSync(target, run.layout.trace);
		expect(openTraceFile(run.layout.trace, run.layout.workspace).isErr()).toBe(true);
		expect(readFileSync(target, "utf8")).toBe("kept\n");
		run.remove();
	});

	test("lines go to the file that was opened, even if the path is later replaced by a symlink", () => {
		const run = tempRun("trace-");
		const target = join(run.root, "target");
		const trace = openTraceFile(run.layout.trace, run.layout.workspace).unwrap();
		const line = { run: "r", execution: null, span: "s", parent: null, kind: "event", name: "n", start: "t", end: null, status: "ok", attrs: {} } as const;

		trace.write(line);
		rmSync(run.layout.trace);
		writeFileSync(target, "kept\n");
		symlinkSync(target, run.layout.trace);
		trace.write(line);
		trace.close();
		expect(readFileSync(target, "utf8")).toBe("kept\n");
		run.remove();
	});

	test("a trace path inside the workspace is refused, however the path reaches it", () => {
		const run = tempRun("trace-");
		const { workspace } = run.layout;
		const elsewhere = join(run.root, "elsewhere");

		mkdirSync(join(workspace, "sub"));
		mkdirSync(elsewhere);
		symlinkSync(workspace, join(elsewhere, "into-workspace"));

		for (const path of [join(workspace, "trace.jsonl"), join(workspace, "sub", "trace.jsonl"), join(workspace, "sub", "..", "trace.jsonl"), join(elsewhere, "into-workspace", "trace.jsonl")]) {
			expect(openTraceFile(path, workspace).isErr()).toBe(true);
		}

		expect(() => statSync(join(workspace, "trace.jsonl"))).toThrow();
		expect(openTraceFile(join(elsewhere, "trace.jsonl"), workspace).isOk()).toBe(true);
		run.remove();
	});
});

describe("a move that held walking keys", () => {
	const walk = (tc: hegel.TestCase) => ({
		forward: tc.draw(gs.sampledFrom([-1, 0, 1] as const)),
		strafe: tc.draw(gs.sampledFrom([-1, 0, 1] as const)),
		jump: tc.draw(gs.booleans()),
		durationMs: tc.draw(gs.integers({ minValue: 100, maxValue: 400 })),
	});

	const holdsWalkingKey = (move: { forward: number; strafe: number }) => move.forward !== 0 || move.strafe !== 0;

	test("property: its settled is blocked when the player is boxed in, and is not blocked when it walks", async () => {
		const boxed = await simRun(new World([], { boxedIn: true }));
		const open = await simRun();

		try {
			const [boxedSdk, openSdk] = [await boxed.control(), await open.control()];

			await hegel.testAsync(
				async (tc) => {
					const move = walk(tc);
					const stuck = (await (await boxedSdk.core.move(move)).unwrap("move").settled).unwrap("settled");
					const walked = (await (await openSdk.core.move(move)).unwrap("move").settled).unwrap("settled");

					expect(stuck.blocked).toBe(holdsWalkingKey(move) ? true : undefined);
					expect(walked.blocked).toBe(holdsWalkingKey(move) ? false : undefined);
				},
				{ testCases: 8 },
			);
		} finally {
			await boxed.stop();
			await open.stop();
		}
	}, 60_000);

	test("has a settled that says nothing of blocked when a newer move replaced it", async () => {
		const run = await simRun(new World([], { boxedIn: true }));

		try {
			const sdk = await run.control();
			const replaced = sdk.core.move({ forward: 1, strafe: 0, durationMs: 5000 });

			await Bun.sleep(150);
			const next = sdk.core.move({ forward: 1, strafe: 0, durationMs: 200 });

			expect((await replaced).unwrap("move")).toMatchObject({ ended: "replaced" });
			expect((await (await replaced).unwrap("move").settled).unwrap("settled").blocked).toBeUndefined();
			expect((await (await next).unwrap("move").settled).unwrap("settled").blocked).toBe(true);
		} finally {
			await run.stop();
		}
	});
});

test("a client whose mod predates aim refuses it as BadArgument saying so, and a relative look still turns", async () => {
	const run = await simRun(new World(), { aims: false });

	try {
		const sdk = await run.control();
		const refused = await sdk.core.aim({ yaw: 90, pitch: 0 });

		expect(refused).toMatchObject({ status: "error", error: { kind: "BadArgument", phase: "validation", field: "input" } });
		expect(refused.isErr() && "message" in refused.error ? refused.error.message : "").toContain("predates aim");
		expect(await sdk.core.look({ yaw: 30, pitch: 0 })).toMatchObject({ status: "ok", value: { turn: { yaw: 30, pitch: 0 } } });
	} finally {
		await run.stop();
	}
});

test.each(["expired", "unsupported"] as const)("an input the client refuses as %s is Busy with that reason, for the SDK caller and in the trace", async (reason) => {
	const run = await simRun();

	try {
		const sdk = await run.control();

		run.sim.submit = async (args) => Result.ok({ commandId: args.commandId, boot: run.sim.boot, duplicate: false, result: "rejected", reason });
		expect(await sdk.core.move({ forward: 1, strafe: 0, durationMs: 100 })).toEqual(Result.err({ kind: "Busy", phase: "dispatch", reason }));
		expect(run.lines().find((line) => line.kind === "game-action" && line.name === "move")?.attrs).toMatchObject({ error: "Busy", reason });
	} finally {
		await run.stop();
	}
});

test("a flood stops dispatch at sixteen requests until answers complete", async () => {
	const run = await simRun();
	const client = createConnection(run.layout.socket);
	client.setEncoding("utf8");
	let received = "";
	client.on("data", (chunk) => {
		received += chunk;
	});

	try {
		await new Promise<void>((resolve) => client.once("connect", resolve));
		client.write(`${JSON.stringify({ id: "hello", kind: "hello", protocol: PROTOCOL_VERSION })}\n`);

		while (!received.includes("\n")) await Bun.sleep(10);
		client.write(`${JSON.stringify({ id: "head", kind: "events.read", cursor: null })}\n`);

		while (received.trim().split("\n").length < 2) await Bun.sleep(10);
		const head: { result: { cursor: number } } = JSON.parse(received.trim().split("\n")[1] ?? "");
		const start = run.lines().length;
		client.write(Array.from({ length: 64 }, (_, i) => JSON.stringify({ id: `wait${i}`, kind: "events.read", cursor: head.result.cursor, waitMs: 300 })).join("\n") + "\n");
		await Bun.sleep(100);
		expect(received).toContain("hello");
		expect(run.lines().length - start).toBe(0);
		await Bun.sleep(300);
		expect(run.lines().length - start).toBe(16);

		while (run.lines().length - start < 64) await Bun.sleep(20);
	} finally {
		client.destroy();
		await run.stop();
	}
});

test("the SDK gets only requested helpers from the observed frame, on either sandbox socket", async () => {
	const run = tempRun("helper-frame-");

	const helpers = {
		heightGrid: { turn: "grid lined up with your view", rows: [["0"]] },
		crosshair: { kind: "target", name: "stone", blocks: 3, inReach: true } as const,
		entities: [
			{ kind: "pig", box: { left: 10, top: 20, right: 30, bottom: 40 }, blocks: 5 },
			{ kind: "item", box: { left: 50, top: 60, right: 70, bottom: 80 }, item: "oak_log" },
			{ kind: "player", box: { left: 5, top: 6, right: 7, bottom: 8 }, blocks: 9, name: "lamo_e5" },
		],
		visibleSurfaces: [{ name: "oak_log", box: { left: 50, top: 20, right: 70, bottom: 90 }, cells: 5, turn: { yaw: -12, pitch: 3 } }],
		screenCues: { crack: 2, overlays: ["water"] as const },
	};

	const sim = new GameSim({ clock: systemClock, world: new World(), ...helpers });

	void sim.start();
	const game = new Game(sim, systemClock);
	const trace = openTraceFile(run.layout.trace, run.layout.workspace).unwrap();

	const broker = (
		await startBroker({
			run: "helpers",
			socketPath: run.layout.socket,
			forkSocketPath: run.layout.forkSocket,
			runtimeSocketPath: run.layout.runtimeSocket,
			trace,
			game,
			reads: ["heightGrid", "crosshair", "entities", "visibleSurfaces", "itemNames", "screenCues"],
			papercut: () => undefined,
		})
	).unwrap();

	try {
		for (const socket of [run.layout.socket, run.layout.forkSocket]) {
			const sdk = connect(socket);

			expect(await sdk.core.observe({ reads: ["heightGrid", "crosshair", "entities", "visibleSurfaces", "itemNames", "screenCues"] })).toMatchObject({ status: "ok", value: helpers });
			const one = await sdk.core.observe({ reads: ["entities"] });

			if (one.isErr()) throw new Error(one.error.kind);
			expect(one.value.entities).toEqual(helpers.entities.map(({ kind, box, blocks, name }) => present({ kind, box, blocks, name })));
			expect(one.value).not.toHaveProperty("heightGrid");
			expect(one.value).not.toHaveProperty("crosshair");
			expect(one.value).not.toHaveProperty("visibleSurfaces");
			expect(one.value).not.toHaveProperty("screenCues");
		}
	} finally {
		await broker.stop();
		trace.close();
		sim.stop();
		run.remove();
	}
});

test("property: once the runtime closes game input, the holder's keys are released and every game request of any execution is refused NoControl, a resume included; reads and papercuts still work, the papercuts stamped post-run", async () => {
	const run = await simRun();

	try {
		const holder = await run.control();
		const moving = holder.core.move({ forward: 1, strafe: 0, durationMs: 8000 });

		await waitUntil(() => run.sim.heldKeys.includes("forward"));
		expect(await filePapercut(run.layout.socket, {}, { summary: "during play", expected: "a", happened: "b" })).toEqual(Result.ok({ recorded: true }));
		expect(await run.runtime({ kind: "control.close" })).toMatchObject({ ok: true, result: { closed: true } });
		expect(await moving).toMatchObject({ status: "error" });
		await waitUntil(() => run.sim.heldKeys.length === 0);
		await run.runtime({ kind: "control.resume" });
		const chats = run.sim.chat.sent.length;

		const requests = [
			{ kind: "control.take" },
			{ kind: "say", text: "after the end" },
			{ kind: "move", forward: 1, strafe: 0, durationMs: 100 },
			{ kind: "look", yaw: 10, pitch: 0 },
			{ kind: "stop" },
			{ kind: "interact", input: { click: "attack" } },
			{ kind: "gui.click", target: { x: 0.5, y: 0.5 }, screen: 1 },
		] as const;

		await hegel.testAsync(
			async (tc) => {
				const request = tc.draw(gs.sampledFrom([...requests]));
				const sdk = tc.draw(gs.booleans()) ? holder : connect(run.layout.socket);

				expect(await sdk.core.send(request)).toMatchObject({ status: "error", error: { code: "no-control" } });
			},
			{ testCases: 30 },
		);
		expect(run.sim.heldKeys).toEqual([]);
		expect(run.sim.chat.sent.length).toBe(chats);
		expect(await holder.core.control.status()).toEqual(Result.ok({ held: false }));
		expect((await holder.core.observe()).isOk()).toBe(true);
		expect(await holder.core.send({ kind: "events.read", cursor: null })).toMatchObject({ status: "ok" });
		expect(await filePapercut(run.layout.socket, {}, { summary: "after the end", expected: "a", happened: "b" })).toEqual(Result.ok({ recorded: true }));
		expect(run.papercuts.map(({ report, stamp }) => [report.summary, stamp.phase])).toEqual([
			["during play", "play"],
			["after the end", "post-run"],
		]);
	} finally {
		await run.stop();
	}
}, 60_000);

describe("a busy frame encoder", () => {
	const png = (() => {
		const image = new PNG({ width: 64, height: 36 });

		image.data.fill(127);

		return PNG.sync.write(image);
	})();

	/** A bridge whose `/frame` answers `429 Encoder busy` while `busy()` says so, and a frame otherwise. */
	const withBridge = async (busy: (asked: number) => boolean, check: (run: ReturnType<typeof tempRun>, asked: () => number) => Promise<void>): Promise<void> => {
		const frozen = new Date();

		let asked = 0;

		const bridge = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: (request) => {
				const url = new URL(request.url);

				if (url.pathname === "/control/status") return Response.json({ boot: "mod-boot", nowMs: Date.now() });

				if (url.pathname !== "/frame") return new Response("", { status: 404 });
				asked++;

				if (busy(asked)) return Response.json({ error: "Encoder busy" }, { status: 429 });

				return new Response(png, { headers: { "X-Frame-Id": "73", "X-Captured-At-Ms": String(Date.now()), "X-Age-Ms": "0" } });
			},
		});

		const run = tempRun("encoder-busy-");
		const trace = openTraceFile(run.layout.trace, run.layout.workspace).unwrap();
		const game = new Game(programmingBridgePort({ baseUrl: bridge.url.toString().replace(/\/$/, ""), token: "test", clock: systemClock }), systemClock);

		const broker = (
			await startBroker({ run: "encoder-busy", socketPath: run.layout.socket, runtimeSocketPath: run.layout.runtimeSocket, trace, game, papercut: () => undefined, now: () => frozen })
		).unwrap();

		try {
			await check(run, () => asked);
		} finally {
			await broker.stop();
			trace.close();
			run.remove();
			await bridge.stop(true);
		}
	};

	test("an observe that finds the encoders taken waits for one and returns the frame", async () => {
		await withBridge(
			(asked) => asked <= 3,
			async (run, asked) => {
				const seen = await connect(run.layout.socket).core.observe();

				expect(seen.isOk()).toBe(true);
				expect(asked()).toBe(4);
			},
		);
	});

	test("an observe whose encoders stay taken for the whole wait is busy, not client-gone, and its refusals do not count toward the refusal limit", async () => {
		await withBridge(
			() => true,
			async (run) => {
				const connection = await rawExecution(run.layout.socket);
				const observe = (id: string) => connection.send({ id, kind: "observe" });
				const first = await Promise.all(Array.from({ length: 33 }, (_, i) => observe(`busy-${i}`)));

				for (const answer of first) expect(answer).toMatchObject({ ok: false, error: { code: "busy" } });
				expect(await connection.send({ id: "later", kind: "ping" })).toMatchObject({ ok: true });
				connection.socket.end();
			},
		);
	});
});
