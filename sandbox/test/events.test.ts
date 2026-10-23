import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { systemClock } from "../../agent-ts/src/clock.ts";
import { BridgePort } from "../../agent-ts/src/live/bridge-port.ts";
import { World } from "../../agent-ts/src/sim/world.ts";
import { connect } from "../../mcsdk/src/client.ts";
import { EventStream } from "../src/events.ts";
import { parseSandboxRequest } from "../src/protocol.ts";
import { ask, simRun } from "./support.ts";

const unwrap = <T>(value: { ok: true; value: T } | { ok: false; error: unknown }): T => {
	if (!value.ok) throw new Error(JSON.stringify(value.error));

	return value.value;
};

test("events.read rejects waits outside its bound and extra fields", () => {
	for (const fields of [{ waitMs: 5001 }, { waitMs: -1 }, { cursor: -1 }, { cursor: 1.5 }, { position: 1 }]) {
		expect(parseSandboxRequest(JSON.stringify({ id: "r", kind: "events.read", cursor: 0, ...fields })).isErr()).toBe(true);
	}
});

test("cursor reads preserve every retained event exactly once and mark exactly the dropped range", async () => {
	const run = await simRun();

	try {
		await hegel.testAsync(async (tc) => {
			const count = tc.draw(gs.integers({ minValue: 0, maxValue: 1600 }));
			const cursor = tc.draw(gs.integers({ minValue: 0, maxValue: count }));
			const stream = new EventStream(run.sim);

			for (let i = 1; i <= count; ++i) stream.append({ kind: "chat", sender: null, own: false, text: String(i) });

			const batch = await stream.read(cursor, 0);

			const first = Math.max(1, count - 1024 + 1);
			const missing = Math.max(0, first - cursor - 1);
			const gap = batch.events.filter((event) => event.kind === "gap");

			expect(gap).toHaveLength(missing > 0 ? 1 : 0);

			if (missing > 0) expect(gap[0]).toMatchObject({ from: cursor + 1, to: first - 1, seq: first - 1 });
			expect(batch.cursor).toBe(count);
			expect(batch.events.filter((event) => event.kind === "chat").map((event) => event.seq)).toEqual(Array.from({ length: count - Math.max(cursor, first - 1) }, (_, i) => Math.max(cursor, first - 1) + i + 1));
		});
	} finally {
		await run.stop();
	}
});

test("the broker polls chat, reports drops and restarts, and keeps readers independent", async () => {
	const run = await simRun();

	try {
		const sdk = connect(run.layout.socket, (await run.register()).token);
		const start = unwrap(await sdk.core.events.read({ cursor: 0 }));
		const waiting = sdk.core.events.read({ cursor: start.cursor, waitMs: 5000 });

		run.sim.chat.arrive("Alex", "hello");
		const batch = unwrap(await waiting);

		expect(batch.events).toContainEqual(expect.objectContaining({ kind: "chat", sender: "Alex", own: false, text: "hello" }));
		expect(unwrap(await sdk.core.events.read({ cursor: start.cursor })).events).toEqual(batch.events);
		expect(unwrap(await sdk.core.events.read({ cursor: batch.cursor })).events).toEqual([]);
		const stream = sdk.core.events.stream({ cursor: start.cursor });
		const item = await stream.next();

		expect(item.value).toEqual({ ok: true, value: batch.events[0] });
		await stream.return(undefined);

		for (let i = 0; i < 300; ++i) run.sim.chat.arrive(null, `line ${i}`);
		const overflow = unwrap(await sdk.core.events.read({ cursor: batch.cursor, waitMs: 2000 }));

		expect(overflow.events).toContainEqual(expect.objectContaining({ kind: "chat.gap", lost: 44 }));
		run.sim.chat.reboot();
		run.sim.chat.arrive("Alex", "after reboot");
		const reboot = unwrap(await sdk.core.events.read({ cursor: overflow.cursor, waitMs: 2000 }));

		expect(reboot.events).toContainEqual(expect.objectContaining({ kind: "chat.gap", lost: null }));
		expect(reboot.events).toContainEqual(expect.objectContaining({ kind: "chat", text: "after reboot" }));
		const sequences = [...batch.events, ...overflow.events, ...reboot.events].map((event) => event.seq);

		expect(new Set(sequences).size).toBe(sequences.length);

		for (const event of reboot.events) expect(Number.isNaN(Date.parse(event.time))).toBe(false);
	} finally {
		await run.stop();
	}
});

test("readers see grants and loss of control even without control", async () => {
	const run = await simRun();

	try {
		const first = await run.register();
		const sdk = connect(run.layout.socket, first.token);
		const start = unwrap(await sdk.core.events.read({ cursor: 0 }));
		const second = await run.register();
		const batch = unwrap(await sdk.core.events.read({ cursor: start.cursor }));

		expect(batch.events.map(({ kind }) => kind)).toEqual(["control.lost", "control.granted"]);
		expect(batch.events[0]).toMatchObject({ execution: first.execution, reason: "preempted" });
		expect(batch.events[1]).toMatchObject({ execution: second.execution });
		await ask(run.layout.runtimeSocket, JSON.stringify({ id: "end", kind: "execution.end", execution: second.execution }));
		expect(unwrap(await sdk.core.events.read({ cursor: batch.cursor })).events).toContainEqual(expect.objectContaining({ kind: "control.lost", execution: second.execution, reason: "ended" }));
	} finally {
		await run.stop();
	}
});

test("waitFor sees new events and observations and reports only whether its predicate held", async () => {
	const run = await simRun();

	try {
		const sdk = connect(run.layout.socket, (await run.register()).token);
		const waiting = sdk.waitFor((input) => input.kind === "event" && input.event.kind === "chat" && input.event.text === "answer me", { timeoutMs: 2000 });
		const arrival = setTimeout(() => run.sim.chat.arrive("Alex", "answer me"), 300);

		expect(await waiting).toEqual({ ok: true, value: { held: true } });
		clearTimeout(arrival);
		expect(await sdk.core.say("answered")).toMatchObject({ ok: true });
		expect(run.sim.chat.sent.at(-1)?.text).toBe("answered");
		expect(await sdk.waitFor((input) => input.kind === "observation" && input.observation.screen?.kind === "game", { timeoutMs: 1000 })).toEqual({ ok: true, value: { held: true } });
		const before = performance.now();

		expect(await sdk.waitFor(() => false, { timeoutMs: 100 })).toEqual({ ok: true, value: { held: false } });
		expect(performance.now() - before).toBeLessThan(600);
		expect(await sdk.waitFor(() => true, { timeoutMs: 0 })).toEqual({ ok: true, value: { held: false } });
		expect(await sdk.waitFor(() => true, { timeoutMs: -1 })).toMatchObject({ ok: false, error: { kind: "BadArgument", field: "timeoutMs" } });
	} finally {
		await run.stop();
	}
});

test("screen, HUD and death changes come from the simulator's screen snapshot", async () => {
	const world = new World();
	const run = await simRun(world);

	try {
		const sdk = connect(run.layout.socket, (await run.register()).token);
		const start = unwrap(await sdk.core.events.read({ cursor: 0 }));

		world.screen = "death";
		world.health = 0;
		const changed = unwrap(await sdk.core.events.read({ cursor: start.cursor, waitMs: 2000 }));

		expect(changed.events).toContainEqual(expect.objectContaining({ kind: "screen.changed", screen: { id: world.screenId, kind: "death", title: "You died!" } }));
		expect(changed.events).toContainEqual(expect.objectContaining({ kind: "death" }));
		expect(changed.events).toContainEqual(expect.objectContaining({ kind: "hud.changed", hud: expect.objectContaining({ health: 0 }) }));
		const before = performance.now();

		expect(unwrap(await sdk.core.events.read({ cursor: changed.cursor, waitMs: 100 })).events).toEqual([]);
		expect(performance.now() - before).toBeGreaterThanOrEqual(90);
	} finally {
		await run.stop();
	}
});


test("event polling reads screen identity without requesting frames", async () => {
	const paths: string[] = [];

	const server = Bun.serve({ port: 0, fetch(request) {
		const path = new URL(request.url).pathname;
		paths.push(path);

		if (path === "/chat") return Response.json({ boot: "test", oldest: 1, newest: 0, events: [] });

		if (path === "/screen") return Response.json({ screen_id: 42, screen: "death", title: "You died!" });

		return new Response(null, { status: 503 });
	} });

	const stream = new EventStream(new BridgePort({ baseUrl: server.url.toString().replace(/\/$/, ""), token: "test", clock: systemClock }));

	try {
		await stream.start();
		const batch = await stream.read(0, 0);
		expect(paths).not.toContain("/frame");
		expect(batch.events).toContainEqual(expect.objectContaining({ kind: "screen.changed", screen: { id: 42, kind: "death", title: "You died!" } }));
	} finally {
		stream.stop();
		await server.stop(true);
	}
});

test("failed screen reads preserve state and do not repeat death on recovery", async () => {
	let failed = false;

	const server = Bun.serve({ port: 0, fetch(request) {
		const path = new URL(request.url).pathname;

		if (path === "/chat") return Response.json({ boot: "test", oldest: 1, newest: 0, events: [] });

		if (path === "/screen") return failed ? new Response(null, { status: 503 }) : Response.json({ screen_id: 42, screen: "death", title: "You died!" });

		return new Response(new Uint8Array([1]), { headers: { "X-Frame-Id": "1", "X-Screen-Id": "42", "X-Age-Ms": "0" } });
	} });

	const stream = new EventStream(new BridgePort({ baseUrl: server.url.toString().replace(/\/$/, ""), token: "test", clock: systemClock }));

	try {
		await stream.start();
		const start = await stream.read(0, 0);
		expect(start.events.filter((event) => event.kind === "death")).toHaveLength(1);
		failed = true;
		expect((await stream.read(start.cursor, 600)).events).toEqual([]);
		failed = false;
		expect((await stream.read(start.cursor, 600)).events).toEqual([]);
	} finally {
		stream.stop();
		await server.stop(true);
	}
});

test("waitFor ignores matching events journaled before the call", async () => {
	const run = await simRun();

	try {
		const sdk = connect(run.layout.socket, (await run.register()).token);
		const before = unwrap(await sdk.core.events.read({ cursor: 0 }));
		run.sim.chat.arrive("Alex", "already answered");
		const old = unwrap(await sdk.core.events.read({ cursor: before.cursor, waitMs: 2000 }));
		expect(old.events).toContainEqual(expect.objectContaining({ kind: "chat", text: "already answered" }));
		expect(await sdk.waitFor((input) => input.kind === "event" && input.event.kind === "chat" && input.event.text === "already answered", { timeoutMs: 100 })).toEqual({ ok: true, value: { held: false } });
	} finally {
		await run.stop();
	}
});


test("head-only reads omit history and future cursors are refused", async () => {
	const run = await simRun();

	try {
		const sdk = connect(run.layout.socket, (await run.register()).token);
		const all = unwrap(await sdk.core.events.read({ cursor: 0 }));
		expect(all.events.length).toBeGreaterThan(0);
		expect(unwrap(await sdk.core.events.read({ cursor: null, waitMs: 5000 }))).toEqual({ cursor: all.cursor, events: [] });
		expect(await sdk.core.events.read({ cursor: all.cursor + 1 })).toMatchObject({ ok: false, error: { kind: "BadArgument" } });
	} finally {
		await run.stop();
	}
});
