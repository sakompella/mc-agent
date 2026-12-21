import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Value } from "typebox/value";
import { connect } from "../../mcsdk/src/client.ts";
import { ActionOutcomeSchema } from "../src/protocol.ts";
import { type Json } from "../src/trace.ts";
import { asWire, rawConnection, rawExecution, type SimRun, simRun } from "./support.ts";
import { CLOCK_SLACK_MS, waitUntil } from "./broker-support.ts";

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
		expect(await first.send({ id: "v", kind: "hello", protocol: 24 })).toMatchObject({ ok: false, error: { code: "bad-request" } });
		const hello = await first.send({ id: "h", kind: "hello", parent: "bash-span", program: { path: "/work/walk.ts", source: "walk()" } });
		const other = await second.send({ id: "h", kind: "hello" });
		// SAFETY: the broker answers hello with the execution it made.
		const execution = (hello.result as { execution: string }).execution;

		expect(hello).toMatchObject({ ok: true, result: { run: "run-1", execution: expect.stringMatching(/^x-/) } });
		expect(other).toMatchObject({ ok: true, result: { execution: expect.stringMatching(/^x-/) } });
		expect(other.result).not.toEqual(hello.result);
		expect(await first.send({ id: "h2", kind: "hello" })).toMatchObject({ ok: false, error: { code: "bad-request" } });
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

	test("a hello that reaches the broker as the run stops starts no execution that the stop leaves open", async () => {
		const stopping = await simRun();
		const connection = rawConnection(stopping.layout.socket);

		expect(await connection.send({ id: "p", kind: "ping" })).toMatchObject({ ok: true });
		connection.socket.write(`${JSON.stringify({ id: "late", kind: "hello" })}\n`);
		await stopping.broker.stop();
		await Bun.sleep(200);
		const started = stopping.lines().flatMap((line) => (line.name === "hello" && line.status === "ok" && line.execution !== null ? [line.execution] : []));

		expect(started.filter((execution) => !stopping.lines().some((line) => line.kind === "execution" && line.execution === execution))).toEqual([]);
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

	test("inputs the stack loses sight of do not count as refusals: a burst of holds that replace each other leaves the execution open", async () => {
		const sdk = await run.control();
		const held = await Promise.all(Array.from({ length: 40 }, () => sdk.core.interact({ hold: "attack", durationMs: 300 })));

		expect(held.filter((outcome) => outcome.isErr() && outcome.error.kind === "ApplicationUnknown").length).toBeGreaterThan(32);
		expect((await sdk.core.observe()).isOk()).toBe(true);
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
			{ id: "hello", kind: "hello" },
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

	test("a broker that cannot be reached is ClientGone, not a throw", async () => {
		const sdk = connect(join(run.root, "no-broker.sock"));

		expect(await sdk.core.observe()).toEqual(Result.err({ kind: "ClientGone", phase: "dispatch" }));
		expect(await sdk.core.look({ yaw: 1, pitch: 0 })).toEqual(Result.err({ kind: "ClientGone", phase: "dispatch" }));
	});

	test("a broker that refuses hello makes every call throw", async () => {
		const path = join(run.root, "refusing.sock");

		const other = createServer((socket) => socket.on("data", () => socket.write(`${JSON.stringify({ id: "r1", ok: false, error: { code: "bad-request", message: "hello refused" } })}\n`)));

		await new Promise<void>((listening) => other.listen(path, listening));
		await expect(connect(path).core.observe()).rejects.toThrow("hello refused");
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
				latency: { bridgeSentAt: number; modReceivedAt: number; appliedAt: number; firstFrame: { frame: string; at: number }; fps: number; tickIntervalMs: number; clockUncertaintyMs: number };
			};

			const inOrder = (stages: number[], slackMs: number) => stages.every((at, i) => i === 0 || at >= (stages[i - 1] ?? 0) - slackMs);

			expect(inOrder([sentAt, ms(line.start), latency.bridgeSentAt], CLOCK_SLACK_MS)).toBe(true);
			expect(inOrder([latency.bridgeSentAt, latency.modReceivedAt], latency.clockUncertaintyMs + CLOCK_SLACK_MS)).toBe(true);
			expect(inOrder([latency.modReceivedAt, latency.appliedAt, latency.firstFrame.at], CLOCK_SLACK_MS)).toBe(true);
			expect(latency.firstFrame.frame).toMatch(/:\d+$/);
			expect(latency).toMatchObject({ fps: 20, tickIntervalMs: 50 });
		}

		const observation = lines.findLast((line) => line.kind === "observation" && line.attrs.frame === observed.frame);

		expect(Number(observation?.attrs.frameCapturedAt)).toBeLessThanOrEqual(ms(observation?.end ?? "") + CLOCK_SLACK_MS);
		expect(Number(observation?.attrs.sentAt)).toBeLessThanOrEqual(ms(observation?.start ?? "") + CLOCK_SLACK_MS);
	});
});
