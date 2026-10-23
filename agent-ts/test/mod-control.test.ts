import { Type } from "@earendil-works/pi-ai";
import { Value } from "typebox/value";
import { expect, test } from "bun:test";
import { systemClock } from "../src/clock.ts";
import { bridgeInstant, commandId, sessionId } from "../src/ids.ts";
import { BridgePort } from "../src/live/bridge-port.ts";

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

			if (!Value.Check(Type.Object({ leaseMs: Type.Optional(Type.Number()), leaseId: Type.Optional(Type.String()), session: Type.Optional(Type.String()), commandId: Type.Optional(Type.String()) }), body))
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
		expect(paths).not.toContain("/input?legacy");
	} finally {
		await port.close();
		server.stop(true);
	}
});

test("a broken session endpoint never falls back to unfenced input", async () => {
	const paths: string[] = [];

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			paths.push(new URL(request.url).pathname);

			return new Response("broken", { status: 503 });
		},
	});

	const port = new BridgePort({ baseUrl: server.url.toString().replace(/\/$/, ""), token: "fake-secret", clock: systemClock });

	try {
		expect((await port.acquire(sessionId("test"))).isErr()).toBe(true);
		expect(paths).toEqual(["/control/status"]);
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

		const rejected = (
			await port.submit({
				session: control.id,
				generation: 1,
				sequence: 1,
				commandId: commandId("expired"),
				sourceFrame: { boot: control.boot, seq: 1 },
				deadline: bridgeInstant(Date.now() + 100),
				input: { kind: "tap", key: "inventory" },
			})
		).unwrap();

		expect(rejected).toMatchObject({ result: "rejected", reason: "stale-generation" });
		expect(acquires).toBe(1);
		expect(renewals).toBe(1);
	} finally {
		await port.close();
		server.stop(true);
	}
});
