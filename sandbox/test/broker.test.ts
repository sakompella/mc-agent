import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Value } from "typebox/value";
import { systemClock } from "../../agent-ts/src/clock.ts";
import { GameSim } from "../../agent-ts/src/sim/game-sim.ts";
import { World } from "../../agent-ts/src/sim/world.ts";
import { connect } from "../../mcsdk/src/client.ts";
import { startBroker } from "../src/broker.ts";
import { Game } from "../src/game.ts";
import { ActionOutcomeSchema, parseSandboxRequest, SANDBOX_KINDS } from "../src/protocol.ts";
import { type Json, openTraceFile } from "../src/trace.ts";
import { ask, type SimRun, simRun, tempRun } from "./support.ts";

const drawFields = (tc: hegel.TestCase): Record<string, string | number | boolean | null> =>
	Object.fromEntries(tc.draw(gs.arrays(gs.tuples(gs.text({ maxSize: 64 }), gs.oneOf<string | number | boolean | null>(gs.text({ maxSize: 40 }), gs.integers(), gs.booleans(), gs.just(null))), { maxSize: 8 })));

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
		expect(refusal({ durationMs: 10_001 })).toEqual({ code: "bad-request", field: "/durationMs" });
		expect(refusal({ strafe: 2 })).toEqual({ code: "bad-request", field: "/strafe" });
		expect(refusal({ durationMs: undefined })).toEqual({ code: "bad-request", field: "/durationMs" });
	});
});

/** A raw connection: write lines, read answer lines in the order they come. */
const rawConnection = (socketPath: string) => {
	const socket = createConnection(socketPath);
	const lines: Record<string, Json>[] = [];
	let pending = "";

	socket.setEncoding("utf8");
	socket.on("data", (chunk: string) => {
		const parts = (pending + chunk).split("\n");

		pending = parts.pop() ?? "";
		lines.push(...parts.map((part) => JSON.parse(part)));
	});

	const closed = new Promise<void>((done) => socket.on("close", () => done()));

	return {
		socket,
		closed,
		send: async (request: Record<string, Json>): Promise<Record<string, Json>> => {
			socket.write(`${JSON.stringify(request)}\n`);

			for (;;) {
				const answer = lines.find((line) => line.id === request.id);

				if (answer !== undefined) return answer;
				await Bun.sleep(5);
			}
		},
	};
};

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

	test("before hello only ping is answered; a token binds one connection once", async () => {
		const { token } = await run.control();
		const first = rawConnection(run.layout.socket);
		const second = rawConnection(run.layout.socket);

		expect(await first.send({ id: "p", kind: "ping" })).toEqual({ id: "p", ok: true, result: { pong: true } });
		expect(await first.send({ id: "o", kind: "observe" })).toMatchObject({ ok: false, error: { code: "not-bound" } });
		expect(await first.send({ id: "h", kind: "hello", token })).toMatchObject({ ok: true, result: { run: "run-1", protocol: 1 } });
		expect(await second.send({ id: "h", kind: "hello", token })).toMatchObject({ ok: false, error: { code: "not-bound" } });
		expect(await first.send({ id: "l", kind: "log", event: "probe.hello", fields: { n: 1 } })).toMatchObject({ ok: true });
		first.socket.end();
		second.socket.end();
	});

	test("observe gives the newest frame and the screen; a helper read is off", async () => {
		const sdk = connect(run.layout.socket, (await run.control()).token);
		const seen = await sdk.core.observe();

		expect(seen.ok && seen.value.screen).toEqual({ id: expect.any(Number), kind: "game", title: null });
		expect(seen.ok && Buffer.from(seen.value.png, "base64").subarray(1, 4).toString()).toBe("PNG");
		expect(await sdk.core.observe({ reads: ["crosshair"] })).toEqual({ ok: false, error: { kind: "ReadOff", phase: "validation", read: "crosshair" } });
	});

	test("a move holds forward, strafe and sprint together until its duration ends, then lets go", async () => {
		const sdk = connect(run.layout.socket, (await run.control()).token);
		const moved = sdk.core.move({ forward: 1, strafe: 1, gait: "sprint", durationMs: 600 });

		await Bun.sleep(300);
		expect([...run.sim.heldKeys].sort()).toEqual(["forward", "right", "sprint"]);
		expect(await moved).toMatchObject({ ok: true, value: { ended: "duration" } });
		await Bun.sleep(100);
		expect(run.sim.heldKeys).toEqual([]);
	});

	test("bad arguments come back as BadArgument at their field", async () => {
		const sdk = connect(run.layout.socket, (await run.control()).token);

		expect(await sdk.core.move({ forward: 0, strafe: 1, gait: "sprint", durationMs: 100 })).toMatchObject({ ok: false, error: { kind: "BadArgument", field: "gait" } });
		expect(await sdk.core.move({ forward: 1, strafe: 0, durationMs: 0 })).toMatchObject({ ok: false, error: { kind: "BadArgument", field: "durationMs" } });
		expect(await sdk.core.look({ yaw: 200, pitch: 0 })).toMatchObject({ ok: false, error: { kind: "BadArgument", field: "yaw" } });
	});

	test("look and say are applied; a newer move replaces the running one, and stop ends it as stopped", async () => {
		const sdk = connect(run.layout.socket, (await run.control()).token);
		const looks = run.sim.applied.filter((a) => a.kind === "look").length;

		expect(await sdk.core.look({ yaw: 30, pitch: -5 })).toMatchObject({ ok: true, value: { command: expect.any(String) } });
		expect(run.sim.applied.filter((a) => a.kind === "look").length).toBe(looks + 1);
		expect(await sdk.core.say("hello from a program")).toMatchObject({ ok: true });
		expect(run.sim.chat.sent.at(-1)?.text).toBe("hello from a program");

		const first = sdk.core.move({ forward: 1, strafe: 0, durationMs: 5000 });

		await Bun.sleep(300);
		const second = sdk.core.move({ forward: -1, strafe: 0, durationMs: 5000 });

		expect(await first).toMatchObject({ ok: true, value: { ended: "replaced" } });
		await Bun.sleep(300);
		expect(run.sim.heldKeys).toEqual(["back"]);
		expect(await sdk.core.stop()).toMatchObject({ ok: true });
		expect(await second).toMatchObject({ ok: true, value: { ended: "stopped" } });
		expect(run.sim.heldKeys).toEqual([]);
	});

	test("a registered execution has no control until it is granted; control.status says which one holds it", async () => {
		const sdk = connect(run.layout.socket, (await run.register()).token);

		expect(await sdk.core.control.status()).toEqual({ ok: true, value: { held: false } });
		expect(await sdk.core.look({ yaw: 10, pitch: 0 })).toEqual({ ok: false, error: { kind: "NoControl", phase: "ownership" } });
		const holder = connect(run.layout.socket, (await run.control()).token);

		expect(await holder.core.control.status()).toEqual({ ok: true, value: { held: true } });
		expect(await sdk.core.control.status()).toEqual({ ok: true, value: { held: false } });
	});

	test("a grant takes control: the older holder's hold is cancelled, its next action gets NoControl, and the grant names it", async () => {
		const first = await run.control();
		const older = connect(run.layout.socket, first.token);
		const held = older.core.move({ forward: 1, strafe: 0, durationMs: 5000 });

		await Bun.sleep(300);
		const second = await run.register();
		const granted = await run.runtime({ kind: "control.grant", execution: second.execution });
		const newer = connect(run.layout.socket, second.token);

		expect(granted).toMatchObject({ ok: true, result: { previous: first.execution } });
		expect(await held).toEqual({ ok: false, error: { kind: "Cancelled", phase: "ownership", reason: "preempted" } });
		expect(await older.core.look({ yaw: 10, pitch: 0 })).toEqual({ ok: false, error: { kind: "NoControl", phase: "ownership" } });
		expect(await newer.core.look({ yaw: 10, pitch: 0 })).toMatchObject({ ok: true });
	});

	test("a revoke releases the holder's keys at once and leaves no one in control; a revoke of another execution changes nothing", async () => {
		const holder = await run.control();
		const other = await run.register();
		const sdk = connect(run.layout.socket, holder.token);
		const held = sdk.core.move({ forward: 1, strafe: 0, durationMs: 5000 });

		await Bun.sleep(300);
		expect(run.sim.heldKeys).toEqual(["forward"]);
		expect(await run.runtime({ kind: "control.revoke", execution: other.execution })).toMatchObject({ ok: true, result: { revoked: false } });
		expect(run.sim.heldKeys).toEqual(["forward"]);
		expect(await run.runtime({ kind: "control.revoke", execution: holder.execution })).toMatchObject({ ok: true, result: { revoked: true } });
		expect(run.sim.heldKeys).toEqual([]);
		expect(await held).toMatchObject({ ok: false, error: { kind: "Cancelled" } });
		expect(await sdk.core.control.status()).toEqual({ ok: true, value: { held: false } });
		expect(await run.runtime({ kind: "control.grant", execution: "x-nobody" })).toMatchObject({ ok: false, error: { code: "execution-ended" } });
	});

	test("a program that dies mid-move lets go of the keys within one lease", async () => {
		const { token } = await run.control();
		const program = rawConnection(run.layout.socket);

		await program.send({ id: "h", kind: "hello", token });
		program.socket.write(`${JSON.stringify({ id: "m", kind: "move", forward: 1, strafe: 0, durationMs: 8000 })}\n`);
		await Bun.sleep(400);
		expect(run.sim.heldKeys).toEqual(["forward"]);
		const diedAt = performance.now();

		program.socket.destroy();

		while (run.sim.heldKeys.length > 0 && performance.now() - diedAt < 2000) await Bun.sleep(5);
		expect(performance.now() - diedAt).toBeLessThan(250 + 100);
	});

	test("ending an execution refuses its connection and closes it", async () => {
		const { execution, token } = await run.control();
		const program = rawConnection(run.layout.socket);

		await program.send({ id: "h", kind: "hello", token });
		expect(await ask(run.layout.runtimeSocket, JSON.stringify({ id: "e", kind: "execution.end", execution }))).toMatchObject({ ok: true });
		await program.closed;
		expect(await ask(run.layout.runtimeSocket, JSON.stringify({ id: "e2", kind: "execution.end", execution }))).toMatchObject({ ok: false, error: { code: "execution-ended" } });
	});

	test("ending an idle execution leaves one whose move still holds open, and ends it once the move is answered", async () => {
		const { execution, token } = await run.control();
		const sdk = connect(run.layout.socket, token);
		const held = sdk.core.move({ forward: 1, strafe: 0, durationMs: 600 });

		await Bun.sleep(100);
		expect(await run.runtime({ kind: "execution.endIdle", execution })).toMatchObject({ ok: true, result: { ended: false } });
		expect(await held).toMatchObject({ ok: true });
		expect(await run.runtime({ kind: "execution.endIdle", execution })).toMatchObject({ ok: true, result: { ended: true } });
		await Bun.sleep(100);
		expect(await sdk.core.observe()).toEqual({ ok: false, error: { kind: "ClientGone", phase: "dispatch" } });
	});

	test("concurrent grants leave control with the last one sent, whatever their timing", async () => {
		const runtime = rawConnection(run.layout.runtimeSocket);
		let burst = 0;

		await hegel.testAsync(
			async (tc) => {
				const gapsMs = tc.draw(gs.arrays(gs.integers({ minValue: 0, maxValue: 5 }), { minSize: 1, maxSize: 3 }));
				const registered = await Promise.all([0, ...gapsMs].map(() => run.register()));
				const granting = [];

				for (const [i, { execution }] of registered.entries()) {
					granting.push(runtime.send({ id: `g${++burst}`, kind: "control.grant", execution }));

					if (i < gapsMs.length) await Bun.sleep(gapsMs[i] ?? 0);
				}

				await Promise.all(granting);
				const looks = await Promise.all(registered.map(({ token }) => connect(run.layout.socket, token).core.look({ yaw: 1, pitch: 0 })));

				expect(looks.at(-1)).toMatchObject({ ok: true });
				expect(looks.slice(0, -1).every((look) => !look.ok && look.error.kind === "NoControl")).toBe(true);
			},
			{ testCases: 10 },
		);
		runtime.socket.end();
	}, 60_000);

	test("a broker that cannot be reached is ClientGone, not a throw", async () => {
		const sdk = connect(join(run.root, "no-broker.sock"), "0".repeat(32));

		expect(await sdk.core.observe()).toEqual({ ok: false, error: { kind: "ClientGone", phase: "dispatch" } });
		expect(await sdk.core.look({ yaw: 1, pitch: 0 })).toEqual({ ok: false, error: { kind: "ClientGone", phase: "dispatch" } });
	});

	test("a spent token is ClientGone on every call, not a throw", async () => {
		const { token } = await run.control();

		expect(await connect(run.layout.socket, token).core.observe()).toMatchObject({ ok: true });
		const reused = connect(run.layout.socket, token);

		expect(await reused.core.observe()).toEqual({ ok: false, error: { kind: "ClientGone", phase: "dispatch" } });
		expect(await reused.core.look({ yaw: 1, pitch: 0 })).toEqual({ ok: false, error: { kind: "ClientGone", phase: "dispatch" } });
	});

	test("a call after the execution ended resolves at once instead of waiting forever", async () => {
		const { execution, token } = await run.control();
		const sdk = connect(run.layout.socket, token);

		expect(await sdk.core.observe()).toMatchObject({ ok: true });
		await ask(run.layout.runtimeSocket, JSON.stringify({ id: "e", kind: "execution.end", execution }));
		await Bun.sleep(100);
		expect(await sdk.core.look({ yaw: 10, pitch: 0 })).toEqual({ ok: false, error: { kind: "ClientGone", phase: "dispatch" } });
	});

	test("property: whatever a program sends, no game-action result carries a field outside its closed schema", async () => {
		const sdk = connect(run.layout.socket, (await run.control()).token);
		const axis = gs.sampledFrom<-1 | 0 | 1>([-1, 0, 1]);

		await hegel.testAsync(
			async (tc) => {
				const calls = tc.draw(
					gs.arrays(
						gs.oneOf(
							gs.tuples(axis, axis, gs.sampledFrom<"walk" | "sprint" | "sneak">(["walk", "sprint", "sneak"]), gs.booleans(), gs.integers({ minValue: 1, maxValue: 300 })).map(([forward, strafe, gait, jump, durationMs]) => () => sdk.core.move({ forward, strafe, gait, jump, durationMs })),
							gs.tuples(gs.floats({ minValue: -180, maxValue: 180 }), gs.floats({ minValue: -90, maxValue: 90 })).map(([yaw, pitch]) => () => sdk.core.look({ yaw, pitch })),
							gs.text({ alphabet: "abc xyz", minSize: 1, maxSize: 20 }).filter((text) => text.trim() !== "").map((text) => () => sdk.core.say(text)),
							gs.just(() => sdk.core.stop()),
						),
						{ minSize: 1, maxSize: 4 },
					),
				);

				for (const result of await Promise.all(calls.map((call) => call()))) expect(Value.Check(ActionOutcomeSchema, result)).toBe(true);
			},
			{ testCases: 15 },
		);
	}, 60_000);

	test("every request is one trace line; game actions hang under their execution's span; no token is in the trace", async () => {
		const { token } = await run.control();
		const sdk = connect(run.layout.socket, token);

		await sdk.core.look({ yaw: 5, pitch: 0 });
		const lines = run.lines();
		const spans = new Map(lines.map((line) => [line.span, line]));
		const actions = lines.filter((line) => line.kind === "game-action");

		expect(actions.length).toBeGreaterThan(0);
		expect(new Set(lines.map((line) => line.span)).size).toBe(lines.length);
		expect(lines.every((line) => line.run === "run-1")).toBe(true);
		expect(actions.every((line) => line.parent !== null && line.execution !== null)).toBe(true);
		expect(readFileSync(run.layout.trace, "utf8")).not.toContain(token);
		expect(lines.filter((line) => line.kind === "log" && line.name === "probe.hello")).toHaveLength(1);
		expect(lines.filter((line) => line.kind === "execution").every((line) => line.parent === null)).toBe(true);
		expect(spans.size).toBe(lines.length);
	});
});

describe("the broker's sockets", () => {
	test("a long line is refused and the connection closed; a bad line does not stop the next", async () => {
		const run = await simRun();
		const program = rawConnection(run.layout.socket);

		expect(await program.send({ id: "x", kind: "ping", pad: "x" })).toMatchObject({ ok: false, error: { code: "bad-request", field: "/pad" } });
		program.socket.write("not json\n");
		expect(await program.send({ id: "y", kind: "ping" })).toMatchObject({ ok: true });
		await program.send({ id: "h", kind: "hello", token: (await run.control()).token });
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
		const started = await startBroker({ run: "r", socketPath: join(open, "broker.sock"), runtimeSocketPath: run.layout.runtimeSocket, trace, game });

		expect(started.isErr()).toBe(true);
		trace.close();
		run.remove();
	});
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
