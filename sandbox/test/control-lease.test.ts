import { Type } from "@earendil-works/pi-ai";
import { Value } from "typebox/value";
import { expect, test } from "bun:test";
import { systemClock } from "../src/bridge/clock.ts";
import { VirtualClock } from "./sim/virtual-clock.ts";
import { bridgeInstant, commandId, sessionId } from "../src/bridge/ids.ts";
import { BridgePort } from "../src/bridge/bridge-port.ts";
import { ModControl } from "../src/bridge/mod-control.ts";
import { join } from "node:path";
import { CONTROL_LEASE_MS, type RenewalEvent } from "../src/bridge/lease.ts";
import { threadLease } from "../src/bridge/lease-thread.ts";
import type { ControlLoss } from "../src/bridge/port.ts";
import { Result } from "better-result";
import { ModBridge } from "./sim/mod-bridge.ts";
import { bootId, controlSessionId } from "../src/bridge/ids.ts";

test.each(["503", "hung"])("renewal retries and reports loss once without reacquiring after %s", async (failure) => {
	const clock = new VirtualClock();
	let renewals = 0;
	let acquires = 0;
	let fail = true;
	let hang = false;
	const losses: string[] = [];

	const control = new ModControl(
		async (path) => {
			const stamp = { boot: "boot", nowMs: 10000 + clock.now() };

			if (path === "/control/acquire") {
				acquires++;

				return Result.ok(Response.json({ ...stamp, session: "s", generation: 1, lease: { id: "l", expiresAtMs: stamp.nowMs + 1000 } }));
			}

			if (path === "/control/renew") {
				renewals++;

				if (hang) return new Promise(() => undefined);

				if (fail) return Result.ok(new Response("temporary", { status: 503 }));

				return Result.ok(Response.json({ ...stamp, generation: 1, lease: { id: "l", expiresAtMs: stamp.nowMs + 1000 } }));
			}

			return Result.ok(Response.json(stamp));
		},
		() => undefined,
		clock,
		(session) => losses.push(session),
	);

	try {
		(await control.acquire()).unwrap();
		await clock.advance(300);
		expect(renewals).toBe(1);
		fail = false;
		await clock.advance(300);
		expect(renewals).toBe(2);
		expect(losses).toEqual([]);
		fail = true;
		hang = failure === "hung";
		await clock.advance(1000);
		expect(losses).toEqual(["s"]);
		await clock.advance(2000);
		expect(losses).toEqual(["s"]);
		expect(acquires).toBe(1);

		const submitted = await control.submit(
			{
				session: controlSessionId("s"),
				generation: 1,
				sequence: 1,
				commandId: commandId("lost"),
				sourceFrame: { boot: bootId("boot"), seq: 1 },
				deadline: bridgeInstant(20000),
				input: { kind: "release" },
			},
			{ release_all: true },
		);

		expect(submitted.isErr() && submitted.error.message).toContain("session lost");
	} finally {
		await control.close();
	}
});

test("after a loss the port takes a new session from a bridge that holds none, and leaves one another sender took alone", async () => {
	const bridge = new ModBridge("test-token");
	const losses: ControlLoss[] = [];
	const port = new BridgePort({ baseUrl: bridge.url, token: "test-token", clock: systemClock, fetch: (input, init) => fetch(input, init) });
	port.listenControlLoss((loss) => losses.push(loss));

	try {
		const first = (await port.acquire(sessionId("test"))).unwrap();
		const other = bridge.acquire();
		await Bun.sleep(400);
		expect(losses.map(({ session, reason }) => [session, reason])).toEqual([[first.id, "foreign-session"]]);
		expect((await port.retake(first.id)).unwrap()).toBeNull();
		expect(bridge.session).toBe(other);
		bridge.end();
		const second = (await port.retake(first.id)).unwrap();
		expect(bridge.session).toBe(second?.id ?? "none");
	} finally {
		await port.close();
		bridge.stop();
	}
});

test("a lost renewal reply retries the same lease id without reacquiring control", async () => {
	const bridge = new ModBridge("test-token");
	let lost = false;
	const losses: string[] = [];
	const renewed: boolean[] = [];

	const port = new BridgePort({
		baseUrl: bridge.url,
		token: "test-token",
		clock: systemClock,
		onControlLost: (session) => losses.push(session),
		onRenewal: (event) => {
			if (event.phase === "answered") renewed.push(event.error === null);
		},
		fetch: async (url, init) => {
			const response = await fetch(url, init);

			if (new URL(String(url)).pathname === "/control/renew" && !lost) {
				lost = true;
				await response.arrayBuffer();
				throw new Error("renewal reply lost after the mod rotated its lease");
			}

			return response;
		},
	});

	try {
		const session = (await port.acquire(sessionId("test"))).unwrap();
		await Bun.sleep(1400);
		expect(lost).toBe(true);
		expect(losses).toEqual([]);
		expect(renewed[0]).toBe(false);
		expect(renewed.slice(1).every(Boolean)).toBe(true);
		expect(renewed.length).toBeGreaterThanOrEqual(3);
		expect(bridge.session).toBe(session.id);
	} finally {
		await port.close();
		bridge.stop();
	}
});

test("a renewal timer delayed past expiry reports permanent loss without sending or reacquiring", async () => {
	const clock = new VirtualClock();
	let stall = 0;
	const requests: string[] = [];
	const losses: unknown[] = [];

	const control = new ModControl(
		async (path) => {
			requests.push(path);

			return Result.ok(Response.json({ boot: "boot", nowMs: 0, session: "s", generation: 1, lease: { id: "l", expiresAtMs: 1000 } }));
		},
		() => undefined,
		{ now: () => clock.now() + stall, sleep: clock.sleep },
		(_session, loss) => losses.push(loss),
	);

	try {
		(await control.acquire()).unwrap();
		stall = 1000;
		await clock.advance(300);
		expect(losses).toEqual([{ session: "s", at: 1300, expiresAt: 1000, reason: "renewal timer passed lease expiry" }]);
		expect(requests).toEqual(["/control/acquire"]);
		await clock.advance(2000);
		expect(losses).toHaveLength(1);
	} finally {
		await control.close();
	}
});

/** The first chunk a child process prints, which the fixtures here print whole. */
const firstOutput = async (stdout: ReadableStream<Uint8Array>): Promise<string> => {
	const reader = stdout.getReader();
	const first = await reader.read();
	reader.releaseLock();

	return new TextDecoder().decode(first.value).trim();
};

/** A `ModBridge` in another process, its URL and its `GET /control/status` answer. */
const bridgeProcess = async () => {
	const child = Bun.spawn([process.execPath, join(import.meta.dir, "sim", "mod-bridge-process.ts")], { stdout: "pipe", stderr: "inherit" });
	const url = await firstOutput(child.stdout);

	const status = async () => {
		const answer: unknown = await (await fetch(`${url}/control/status`, { headers: { Authorization: "Bearer test-token" } })).json();

		if (!Value.Check(Type.Object({ session: Type.Union([Type.String(), Type.Null()]), heldKeys: Type.Array(Type.String()) }), answer)) throw new Error("status unreadable");

		return answer;
	};

	return { url, status, stop: () => child.kill() };
};

const blockThisThread = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

test("the lease is renewed while this thread is blocked for 1200 ms, and the session stays valid", async () => {
	const bridge = await bridgeProcess();
	const renewals: RenewalEvent[] = [];
	const losses: unknown[] = [];
	const port = new BridgePort({ baseUrl: bridge.url, token: "test-token", clock: systemClock, onRenewal: (event) => renewals.push(event), onControlLost: (session) => losses.push(session) });

	try {
		const session = (await port.acquire(sessionId("test"))).unwrap();
		const before = performance.now();
		const timerDelay = new Promise<number>((resolve) => setTimeout(() => resolve(performance.now() - before - 10), 10));
		// Block this thread as a long synchronous commit would, without busy-waiting or loading the host.
		blockThisThread(1200);
		const unblocked = systemClock.now();

		expect(await timerDelay).toBeGreaterThan(1000);
		const answered = renewals.filter((event) => event.phase === "answered" && event.error === null && event.at < unblocked);
		expect(answered.length).toBeGreaterThanOrEqual(3);
		expect((await bridge.status()).session).toBe(session.id);
		await Bun.sleep(400);
		expect(losses).toEqual([]);
		expect((await bridge.status()).session).toBe(session.id);
	} finally {
		await port.close();
		bridge.stop();
	}
});

test.each([
	["on the lease worker", {}],
	["on this thread, with a given fetch", { fetch: (input: string | URL | Request, init?: RequestInit) => fetch(input, init) }],
])("the port asks the mod for the lease it was given, at acquire and at every renewal, %s", async (_where, extra) => {
	const asked: unknown[] = [];

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			const stamp = { boot: "mod-boot", nowMs: Date.now() };

			if (path === "/control/status") return Response.json({ ...stamp, generation: 1, commands: [], heldKeys: [], lastReleaseAtMs: null });
			const body: unknown = await request.json();
			const leaseMs = Value.Check(Type.Object({ leaseMs: Type.Optional(Type.Number()) }), body) ? body.leaseMs : undefined;

			if (path === "/control/acquire" || path === "/control/renew") {
				asked.push(leaseMs);

				return Response.json({ ...stamp, session: "native-session", generation: 1, lease: { id: `lease-${asked.length}`, expiresAtMs: Date.now() + (leaseMs ?? 0) } });
			}

			return Response.json(stamp);
		},
	});

	const port = new BridgePort({ baseUrl: server.url.toString().replace(/\/$/, ""), token: "fake-secret", clock: systemClock, controlLeaseMs: 2500, ...extra });

	try {
		(await port.acquire(sessionId("test"))).unwrap();
		await Bun.sleep(700);
		expect(asked.length).toBeGreaterThanOrEqual(3);
		expect(new Set(asked)).toEqual(new Set([2500]));
	} finally {
		await port.close();
		server.stop(true);
	}
});

test("closing the port stops renewal and releases the session", async () => {
	const bridge = await bridgeProcess();
	const renewals: RenewalEvent[] = [];
	const port = new BridgePort({ baseUrl: bridge.url, token: "test-token", clock: systemClock, onRenewal: (event) => renewals.push(event) });

	try {
		(await port.acquire(sessionId("test"))).unwrap();
		await Bun.sleep(400);
		await port.close();
		const closed = renewals.length;
		expect(closed).toBeGreaterThan(0);
		expect((await bridge.status()).session).toBeNull();
		await Bun.sleep(700);
		expect(renewals).toHaveLength(closed);
	} finally {
		bridge.stop();
	}
});

test.each(["killed", "ending without closing"])("a lease holder's process %s stops renewing, and the mod drops its held keys at expiry", async (how) => {
	const bridge = await bridgeProcess();
	const holder = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures", "lease-holder.ts"), bridge.url, how === "killed" ? "wait" : "exit"], { stdout: "pipe", stderr: "inherit" });

	try {
		expect(await firstOutput(holder.stdout)).toBe("held");

		if (how === "killed") holder.kill("SIGKILL");
		await holder.exited;
		const gone = performance.now();
		expect((await bridge.status()).heldKeys).toEqual(["forward"]);

		while ((await bridge.status()).session !== null) {
			expect(performance.now() - gone).toBeLessThan(1500);
			await Bun.sleep(50);
		}

		expect((await bridge.status()).heldKeys).toEqual([]);
	} finally {
		holder.kill();
		bridge.stop();
	}
});

const leaseEvents = () => {
	const losses: ControlLoss[] = [];

	return { losses, events: { lost: (loss: ControlLoss) => losses.push(loss), renewal: () => undefined, sampled: () => undefined } };
};

const connection = { baseUrl: "http://127.0.0.1:9", token: "t", timeoutMs: 100 };

test("a lease worker that fails to start fails the acquire and reports no loss", async () => {
	const { losses, events } = leaseEvents();
	const lease = threadLease(connection, systemClock, CONTROL_LEASE_MS, join(import.meta.dir, "fixtures", "failing-lease-worker.ts"))(events);
	const acquired = await lease.acquire();
	expect(acquired.isErr() && acquired.error.message).toContain("lease worker failed");
	expect(losses).toEqual([]);
	await lease.stop();
});

test("a lease worker that fails while holding a session reports it lost once, and later requests fail", async () => {
	const { losses, events } = leaseEvents();
	const lease = threadLease(connection, systemClock, CONTROL_LEASE_MS, join(import.meta.dir, "fixtures", "crashing-lease-worker.ts"))(events);
	(await lease.acquire()).unwrap();
	await Bun.sleep(300);
	expect(losses).toEqual([{ session: controlSessionId("crashing"), at: expect.any(Number), expiresAt: null, reason: expect.stringContaining("renewal crashed") }]);
	expect((await lease.acquire()).isErr()).toBe(true);
	await lease.stop();
	expect(losses).toHaveLength(1);
});
