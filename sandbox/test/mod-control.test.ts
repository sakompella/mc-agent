import { Type } from "@earendil-works/pi-ai";
import type { Static } from "typebox";
import { Value } from "typebox/value";
import { expect, test } from "bun:test";
import { systemClock } from "../src/bridge/clock.ts";
import { bridgeInstant, commandId, sessionId } from "../src/bridge/ids.ts";
import { BridgePort } from "../src/bridge/bridge-port.ts";
import { controlSessionId } from "../src/bridge/ids.ts";

test("native sessions use the mod clock, retry commands, renew the latest lease and fence through stop", async () => {
	const paths: string[] = [];
	const inputs: { commandId?: string }[] = [];
	let generation = 7;
	let lease = "lease-0";
	let renewals = 0;
	let released = false;
	let receipt: object | null = null;
	const stamp = () => ({ boot: "mod-boot", nowMs: Date.now() });

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			paths.push(path);

			if (path === "/control/status")
				return Response.json({ ...stamp(), generation, commands: receipt === null ? [] : [{ receipt, state: "applied", appliedAtMs: Date.now() }], heldKeys: [], lastReleaseAtMs: Date.now() });
			const body: unknown = await request.json();

			if (
				!Value.Check(
					Type.Object({ leaseMs: Type.Optional(Type.Number()), leaseId: Type.Optional(Type.String()), session: Type.Optional(Type.String()), commandId: Type.Optional(Type.String()) }),
					body,
				)
			)
				return new Response("bad request", { status: 400 });

			if (path === "/control/acquire") return Response.json({ ...stamp(), session: "native-session", generation, lease: { id: lease, expiresAtMs: Date.now() + (body.leaseMs ?? 1000) } });

			if (path === "/control/renew") {
				expect(body.leaseId).toBe(lease);
				lease = `lease-${++renewals}`;

				return Response.json({ ...stamp(), generation, lease: { id: lease, expiresAtMs: Date.now() + (body.leaseMs ?? 1000) } });
			}

			if (path === "/control/stop") return Response.json({ ...stamp(), generation: ++generation, fencedAtMs: Date.now() });

			if (path === "/control/release") {
				released = true;

				return Response.json(stamp());
			}

			if (path === "/input") {
				inputs.push(body);
				const duplicate = receipt !== null;

				if (!duplicate) receipt = { ...stamp(), commandId: body.commandId, result: "admitted", duplicate: false, seq: 1 };

				return Response.json({ ...receipt, duplicate }, { status: 202 });
			}

			return new Response("", { status: 404 });
		},
	});

	const port = new BridgePort({ baseUrl: server.url.toString().replace(/\/$/, ""), token: "fake-secret", clock: systemClock });

	try {
		const before = Date.now();
		expect((await port.time()).unwrap()).toBeGreaterThanOrEqual(before);
		const control = (await port.acquire(sessionId("test"))).unwrap();
		expect(control).toMatchObject({ id: "native-session", boot: "mod-boot", generation: 7 });

		const command = {
			session: control.id,
			generation: control.generation,
			sequence: 1,
			commandId: commandId("one"),
			sourceFrame: { boot: control.boot, seq: 1 },
			deadline: bridgeInstant(Date.now() + 500.75),
			input: { kind: "hold" as const, keys: ["forward" as const] },
		};

		expect((await port.submit(command)).unwrap()).toMatchObject({ result: "admitted", duplicate: false });
		expect((await port.submit(command)).unwrap()).toMatchObject({ result: "admitted", duplicate: true });
		expect(inputs[0]).toMatchObject({ session: "native-session", generation: 7, sequence: 1, commandId: "one", deadlineMs: Math.floor(command.deadline), input: { hold: ["forward"] } });
		expect((await port.status(control.id)).unwrap().commands[0]).toMatchObject({ commandId: "one", state: "applied" });
		await Bun.sleep(720);
		expect(renewals).toBeGreaterThanOrEqual(2);
		expect((await port.revoke(control.id, 8)).unwrap().generation).toBe(8);
		await port.close();
		expect(released).toBe(true);
		const count = renewals;
		await Bun.sleep(350);
		expect(renewals).toBe(count);
		expect(paths.filter((path) => path === "/input")).toHaveLength(2);
	} finally {
		await port.close();
		server.stop(true);
	}
});

test.each([404, 503])("a bridge whose control status answers %d is refused and never sent unfenced input", async (status) => {
	const paths: string[] = [];

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			paths.push(new URL(request.url).pathname);

			return new Response("broken", { status });
		},
	});

	const port = new BridgePort({ baseUrl: server.url.toString().replace(/\/$/, ""), token: "fake-secret", clock: systemClock });

	try {
		expect((await port.acquire(sessionId("test"))).isErr()).toBe(true);
		expect((await port.newestFrame()).isErr()).toBe(true);
		expect(paths).toEqual(["/control/status", "/control/status"]);
	} finally {
		await port.close();
		server.stop(true);
	}
});

test("a lost lease never reacquires control and mod refusals stay refusals", async () => {
	let acquires = 0;
	let renewals = 0;
	const stamp = { boot: "boot", nowMs: Date.now() };

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;

			if (path === "/control/status") return Response.json({ ...stamp, generation: 1, commands: [], heldKeys: [] });

			if (path === "/control/acquire") {
				acquires++;

				return Response.json({ ...stamp, session: "s", generation: 1, lease: { id: "l", expiresAtMs: Date.now() + 1000 } });
			}

			if (path === "/control/renew") {
				renewals++;

				return Response.json({ ...stamp, result: "rejected", reason: "lease-expired" });
			}

			if (path === "/input") {
				const body: unknown = await request.json();

				if (!Value.Check(Type.Object({ commandId: Type.String() }), body)) return new Response("", { status: 400 });

				return Response.json({ ...stamp, commandId: body.commandId, duplicate: false, result: "rejected", reason: "lease-expired" }, { status: 409 });
			}

			return new Response("", { status: 404 });
		},
	});

	const port = new BridgePort({ baseUrl: server.url.toString().replace(/\/$/, ""), token: "fake-secret", clock: systemClock });

	try {
		const control = (await port.acquire(sessionId("test"))).unwrap();
		await Bun.sleep(750);

		const rejected = await port.submit({
			session: control.id,
			generation: 1,
			sequence: 1,
			commandId: commandId("expired"),
			sourceFrame: { boot: control.boot, seq: 1 },
			deadline: bridgeInstant(Date.now() + 100),
			input: { kind: "tap", key: "inventory" },
		});

		expect(rejected.isErr() && rejected.error.message).toContain("session lost");
		expect(acquires).toBe(1);
		expect(renewals).toBe(1);
	} finally {
		await port.close();
		server.stop(true);
	}
});

test("an aim goes to the mod as `aim`, and a mod older than it, which answers 400, rejects it as an unknown input", async () => {
	const stamp = { boot: "mod-boot", nowMs: Date.now() };
	const inputs: unknown[] = [];

	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;

			if (path === "/control/status") return Response.json({ ...stamp, generation: 1, commands: [], heldKeys: [] });

			if (path === "/control/acquire") return Response.json({ ...stamp, session: "s", generation: 1, lease: { id: "l", expiresAtMs: Date.now() + 1000 } });

			if (path === "/input") {
				inputs.push(await request.json());

				return Response.json({ ...stamp, error: "unknown field: aim", result: "rejected", reason: "bad-request" }, { status: 400 });
			}

			if (path === "/control/release") return Response.json(stamp);

			return new Response("", { status: 404 });
		},
	});

	const port = new BridgePort({ baseUrl: server.url.toString().replace(/\/$/, ""), token: "fake-secret", clock: systemClock });

	try {
		const control = (await port.acquire(sessionId("test"))).unwrap();

		const receipt = await port.submit({
			session: control.id,
			generation: 1,
			sequence: 1,
			commandId: commandId("aim"),
			sourceFrame: { boot: control.boot, seq: 1 },
			deadline: bridgeInstant(Date.now() + 1000),
			input: { kind: "aim", yaw: -135.5, pitch: 20 },
		});

		expect(receipt.unwrap()).toMatchObject({ commandId: "aim", result: "rejected", reason: "unknown-input" });
		expect(inputs).toMatchObject([{ commandId: "aim", input: { aim: { yaw_deg: -135.5, pitch_deg: 20 } } }]);
	} finally {
		await port.close();
		server.stop(true);
	}
});

test("status accepts transient tap keys and exposes only held BridgeKeys", async () => {
	const heldKeys = ["forward", "attack", "hotbar_1", "hotbar_9", "inventory", "close_screen", "respawn"];

	const port = new BridgePort({ baseUrl: "http://mod", token: "test", clock: systemClock, fetch: async () => Response.json({ boot: "boot", nowMs: 1234, generation: 1, commands: [], heldKeys }) });

	try {
		expect((await port.time()).unwrap()).toBe(bridgeInstant(1234));
		expect((await port.status(controlSessionId("test"))).unwrap().held).toEqual(["forward", "attack"]);
	} finally {
		await port.close();
	}
});

test.each(["stale-screen", "screen-not-clickable"])("a click the mod rejected as %s is read from the status with that reason", async (reason) => {
	const receipt = { boot: "boot", nowMs: 1234, commandId: "click", duplicate: false, result: "admitted", seq: 1 };
	const commands = [{ receipt, state: "rejected", reason, endedAtMs: 1234 }];

	const port = new BridgePort({ baseUrl: "http://mod", token: "test", clock: systemClock, fetch: async () => Response.json({ boot: "boot", nowMs: 1234, generation: 1, commands, heldKeys: [] }) });

	try {
		expect((await port.status(controlSessionId("test"))).unwrap().commands).toEqual([
			{ commandId: commandId("click"), state: "rejected", reason, receivedAt: bridgeInstant(1234), endedAt: bridgeInstant(1234) },
		]);
	} finally {
		await port.close();
	}
});

test("an applied look is read from the status with the turn the mod says it made", async () => {
	const receipt = { boot: "boot", nowMs: 1234, commandId: "look", duplicate: false, result: "admitted", seq: 1 };
	const commands = [{ receipt, state: "applied", appliedAtMs: 1234, turn: { yawDeg: 30, pitchDeg: 12.5 } }];

	const port = new BridgePort({ baseUrl: "http://mod", token: "test", clock: systemClock, fetch: async () => Response.json({ boot: "boot", nowMs: 1234, generation: 1, commands, heldKeys: [] }) });

	try {
		expect((await port.status(controlSessionId("test"))).unwrap().commands).toEqual([
			{ commandId: commandId("look"), state: "applied", receivedAt: bridgeInstant(1234), appliedAt: bridgeInstant(1234), turn: { yaw: 30, pitch: 12.5 } },
		]);
	} finally {
		await port.close();
	}
});

test("a measured hold that ended is read from the status with how far the mod says it moved the player", async () => {
	const receipt = { boot: "boot", nowMs: 1234, commandId: "walk", duplicate: false, result: "admitted", seq: 1 };
	const commands = [{ receipt, state: "applied", appliedAtMs: 1234, moved: { dx: -1.5, dy: 0, dz: 2.3 } }];

	const port = new BridgePort({ baseUrl: "http://mod", token: "test", clock: systemClock, fetch: async () => Response.json({ boot: "boot", nowMs: 1234, generation: 1, commands, heldKeys: [] }) });

	try {
		expect((await port.status(controlSessionId("test"))).unwrap().commands).toEqual([
			{ commandId: commandId("walk"), state: "applied", receivedAt: bridgeInstant(1234), appliedAt: bridgeInstant(1234), moved: { dx: -1.5, dy: 0, dz: 2.3 } },
		]);
	} finally {
		await port.close();
	}
});

test("concurrent hold and pulse use one ordered sender without status reads, and a send that fails in transit goes again, resized, before the next", async () => {
	let unblock: () => void = () => undefined;
	let arrive: () => void = () => undefined;

	const blocked = new Promise<void>((resolve) => {
		unblock = resolve;
	});

	const arrived = new Promise<void>((resolve) => {
		arrive = resolve;
	});

	const Posted = Type.Object({
		generation: Type.Integer(),
		sequence: Type.Integer(),
		commandId: Type.String(),
		deadlineMs: Type.Number(),
		input: Type.Object({ hold_ms: Type.Optional(Type.Number()) }),
	});

	const posted: Static<typeof Posted>[] = [];
	let reads = 0;

	const port = new BridgePort({
		baseUrl: "http://mod",
		token: "test",
		clock: systemClock,
		fetch: async (url, options) => {
			const path = new URL(String(url)).pathname;
			const stamp = { boot: "boot", nowMs: Date.now() };

			if (path === "/control/status") {
				reads++;

				return Response.json({ ...stamp, generation: 1, commands: [], heldKeys: [] });
			}

			if (path === "/control/acquire") return Response.json({ ...stamp, session: "s", generation: 1, lease: { id: "l", expiresAtMs: stamp.nowMs + 1000 } });

			if (path === "/input") {
				const body: unknown = JSON.parse(String(options?.body));

				if (!Value.Check(Posted, body)) throw new Error("invalid input");
				posted.push(body);

				if (posted.length === 1) {
					arrive();
					await blocked;
					throw new Error("connection reset");
				}

				return Response.json({ ...stamp, commandId: body.commandId, duplicate: false, result: "admitted" });
			}

			return Response.json(stamp);
		},
	});

	try {
		const control = (await port.acquire(sessionId("test"))).unwrap();
		const before = reads;
		const base = { session: control.id, generation: 1, sourceFrame: { boot: control.boot, seq: 1 }, deadline: bridgeInstant(Date.now() + 500) };
		const hold = port.submit({ ...base, sequence: 1, commandId: commandId("hold"), input: { kind: "hold", keys: ["forward"] } });
		const pulse = port.submit({ ...base, sequence: 2, commandId: commandId("tap"), input: { kind: "tap", key: "inventory" } });
		await arrived;
		expect(posted.map((p) => p.sequence)).toEqual([1]);
		await Bun.sleep(30);
		unblock();
		expect((await hold).unwrap().result).toBe("admitted");
		expect((await pulse).unwrap().result).toBe("admitted");
		expect(posted.map((p) => [p.sequence, p.commandId])).toEqual([
			[1, "hold"],
			[1, "hold"],
			[2, "tap"],
		]);
		const [first, again] = posted;
		expect({ ...again, input: {} }).toEqual({ ...first, input: {} });
		expect(again!.input.hold_ms!).toBeLessThan(first!.input.hold_ms! - 20);
		expect(reads).toBe(before);
	} finally {
		unblock();
		await port.close();
	}
});

test("a submission whose action ended sends no retry, and a revoke goes out while it is pending", async () => {
	let unblock: () => void = () => undefined;
	let arrive: () => void = () => undefined;

	const blocked = new Promise<void>((resolve) => {
		unblock = resolve;
	});

	const arrived = new Promise<void>((resolve) => {
		arrive = resolve;
	});

	const paths: string[] = [];
	const stamp = () => ({ boot: "boot", nowMs: Date.now() });

	const port = new BridgePort({
		baseUrl: "http://mod",
		token: "test",
		clock: systemClock,
		fetch: async (url) => {
			const path = new URL(String(url)).pathname;
			paths.push(path);

			if (path === "/control/status") return Response.json({ ...stamp(), generation: 1, commands: [], heldKeys: [] });

			if (path === "/control/acquire") return Response.json({ ...stamp(), session: "s", generation: 1, lease: { id: "l", expiresAtMs: Date.now() + 1000 } });

			if (path === "/control/stop") return Response.json({ ...stamp(), generation: 2, fencedAtMs: Date.now() });

			if (path === "/input") {
				arrive();
				await blocked;
				throw new Error("connection reset");
			}

			return Response.json(stamp());
		},
	});

	try {
		const control = (await port.acquire(sessionId("test"))).unwrap();
		const ended = new AbortController();

		const hold = port.submit(
			{
				session: control.id,
				generation: 1,
				sequence: 1,
				commandId: commandId("hold"),
				sourceFrame: { boot: control.boot, seq: 1 },
				deadline: bridgeInstant(Date.now() + 500),
				input: { kind: "hold", keys: ["forward"] },
			},
			ended.signal,
		);

		await arrived;
		ended.abort();
		expect((await port.revoke(control.id, 2)).unwrap().generation).toBe(2);
		unblock();
		expect((await hold).isErr()).toBe(true);
		expect(paths.filter((path) => path === "/input")).toHaveLength(1);
	} finally {
		unblock();
		await port.close();
	}
});
