import { expect, test } from "bun:test";
import { Result } from "better-result";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { systemClock } from "../src/bridge/clock.ts";
import { BridgePort } from "../src/bridge/bridge-port.ts";
import { World } from "./sim/world.ts";
import { connect } from "../../mcsdk/src/client.ts";
import { createEvents } from "../../mcsdk/src/events.ts";
import type { DamageEvent, EventsArgs, GameEvent, Outcome } from "../../mcsdk/src/public.ts";
import { EventStream } from "../src/events.ts";
import { parseSandboxRequest } from "../src/protocol.ts";
import { rawExecution, simRun } from "./support.ts";

const unwrap = <T>(value: Result<T, unknown>): T => value.unwrap();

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
			expect(batch.events.filter((event) => event.kind === "chat").map((event) => event.seq)).toEqual(
				Array.from({ length: count - Math.max(cursor, first - 1) }, (_, i) => Math.max(cursor, first - 1) + i + 1),
			);
		});
	} finally {
		await run.stop();
	}
});

test("the broker polls chat, reports drops and restarts, and keeps readers independent", async () => {
	const run = await simRun();

	try {
		const sdk = connect(run.layout.socket);
		const start = unwrap(await sdk.core.events.read({ cursor: 0 }));
		const waiting = sdk.core.events.read({ cursor: start.cursor, waitMs: 5000 });

		run.sim.chat.arrive("Alex", "hello");
		const batch = unwrap(await waiting);

		expect(batch.events).toContainEqual(expect.objectContaining({ kind: "chat", sender: "Alex", own: false, text: "hello" }));
		expect(unwrap(await sdk.core.events.read({ cursor: start.cursor })).events).toEqual(batch.events);
		expect(unwrap(await sdk.core.events.read({ cursor: batch.cursor })).events).toEqual([]);
		const stream = sdk.core.events.stream({ cursor: start.cursor });
		const item = await stream.next();

		expect(item.value).toEqual(Result.ok(batch.events[0]));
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
		const first = await rawExecution(run.layout.socket);
		const sdk = connect(run.layout.socket);

		await first.send({ id: "take", kind: "control.take" });
		const start = unwrap(await sdk.core.events.read({ cursor: 0 }));
		const second = await rawExecution(run.layout.socket);

		await second.send({ id: "take", kind: "control.take" });
		const batch = unwrap(await sdk.core.events.read({ cursor: start.cursor }));

		expect(batch.events.map(({ kind }) => kind)).toEqual(["control.lost", "control.granted"]);
		expect(batch.events[0]).toMatchObject({ execution: first.execution, reason: "preempted" });
		expect(batch.events[1]).toMatchObject({ execution: second.execution });
		second.socket.destroy();
		await second.closed;
		expect(unwrap(await sdk.core.events.read({ cursor: batch.cursor, waitMs: 1000 })).events).toContainEqual(
			expect.objectContaining({ kind: "control.lost", execution: second.execution, reason: "ended" }),
		);
		first.socket.destroy();
	} finally {
		await run.stop();
	}
});

test("waitFor sees new events and observations and reports only whether its predicate held", async () => {
	const run = await simRun();

	try {
		const sdk = await run.control();
		const waiting = sdk.waitFor((input) => input.kind === "event" && input.event.kind === "chat" && input.event.text === "answer me", { timeoutMs: 2000 });
		const arrival = setTimeout(() => run.sim.chat.arrive("Alex", "answer me"), 300);

		expect(await waiting).toEqual(Result.ok({ held: true }));
		clearTimeout(arrival);
		expect(await sdk.core.say("answered")).toMatchObject({ status: "ok" });
		expect(run.sim.chat.sent.at(-1)?.text).toBe("answered");
		expect(await sdk.waitFor((input) => input.kind === "observation" && input.observation.screen?.kind === "game", { timeoutMs: 1000 })).toEqual(Result.ok({ held: true }));
		const before = performance.now();

		expect(await sdk.waitFor(() => false, { timeoutMs: 100 })).toEqual(Result.ok({ held: false }));
		expect(performance.now() - before).toBeLessThan(600);
		expect(await sdk.waitFor(() => true, { timeoutMs: 0 })).toEqual(Result.ok({ held: false }));
		expect(await sdk.waitFor(() => true, { timeoutMs: -1 })).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "timeoutMs" } });
	} finally {
		await run.stop();
	}
});

test("screen, HUD and death changes come from the simulator's screen snapshot", async () => {
	const world = new World();
	const run = await simRun(world);

	try {
		const sdk = connect(run.layout.socket);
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

	const server = Bun.serve({
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			paths.push(path);

			if (path === "/chat") return Response.json({ boot: "test", oldest: 1, newest: 0, events: [] });

			if (path === "/screen") return Response.json({ screen_id: 42, screen: "death", title: "You died!" });

			return new Response(null, { status: 503 });
		},
	});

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

	const server = Bun.serve({
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;

			if (path === "/chat") return Response.json({ boot: "test", oldest: 1, newest: 0, events: [] });

			if (path === "/screen") return failed ? new Response(null, { status: 503 }) : Response.json({ screen_id: 42, screen: "death", title: "You died!" });

			return new Response(new Uint8Array([1]), { headers: { "X-Frame-Id": "1", "X-Screen-Id": "42", "X-Age-Ms": "0" } });
		},
	});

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
		const sdk = connect(run.layout.socket);
		const before = unwrap(await sdk.core.events.read({ cursor: 0 }));
		run.sim.chat.arrive("Alex", "already answered");
		const old = unwrap(await sdk.core.events.read({ cursor: before.cursor, waitMs: 2000 }));
		expect(old.events).toContainEqual(expect.objectContaining({ kind: "chat", text: "already answered" }));
		expect(await sdk.waitFor((input) => input.kind === "event" && input.event.kind === "chat" && input.event.text === "already answered", { timeoutMs: 100 })).toEqual(Result.ok({ held: false }));
	} finally {
		await run.stop();
	}
});

test("head-only reads omit history and future cursors are refused", async () => {
	const run = await simRun();

	try {
		const sdk = connect(run.layout.socket);
		const all = unwrap(await sdk.core.events.read({ cursor: 0 }));
		expect(all.events.length).toBeGreaterThan(0);
		expect(unwrap(await sdk.core.events.read({ cursor: null, waitMs: 5000 }))).toEqual({ cursor: all.cursor, events: [] });
		expect(await sdk.core.events.read({ cursor: all.cursor + 1 })).toMatchObject({ status: "error", error: { kind: "BadArgument" } });
	} finally {
		await run.stop();
	}
});

/** `events.read` over a fixed journal whose head is `head`: each read hands over at most `per` events, and one past the last event ends the journal with `ClientGone`. */
const fixedJournal =
	(events: readonly GameEvent[], head: number, per: number) =>
	async (request: EventsArgs): Promise<Outcome<unknown>> => {
		if (request.cursor === null) return Result.ok({ cursor: head, events: [] });
		const after = events.filter((event) => event.seq > (request.cursor ?? 0)).slice(0, per);
		const last = after.at(-1);

		return last === undefined ? Result.err({ kind: "ClientGone", phase: "dispatch" }) : Result.ok({ cursor: last.seq, events: after });
	};

const HUD = { health: 20, hunger: 20, armor: 0, air: null, xpLevel: 0 };

test("property: on(['damage']) hands over each drop of the HUD's health after the call, from the last health shown before it, however the reads are batched", async () => {
	await hegel.testAsync(async (tc) => {
		/** -2 is a chat line, -1 a HUD not shown, and the rest the health a HUD shows. */
		const readings = tc.draw(gs.arrays(gs.integers({ minValue: -2, maxValue: 20 }), { maxSize: 40 }));
		const time = "2026-10-28T12:00:00.000Z";

		const events = readings.map((reading, i): GameEvent =>
			reading === -2 ? { kind: "chat", sender: "Alex", own: false, text: "hi", seq: i + 1, time } : { kind: "hud.changed", hud: reading === -1 ? null : { ...HUD, health: reading }, seq: i + 1, time },
		);

		const head = tc.draw(gs.integers({ minValue: 0, maxValue: events.length }));
		const seen: DamageEvent[] = [];
		const subscription = createEvents(fixedJournal(events, head, tc.draw(gs.integers({ minValue: 1, maxValue: 5 })))).on(["damage"], (damage) => void seen.push(damage));

		expect(await subscription.ended).toMatchObject({ status: "error", error: { kind: "ClientGone" } });
		const drops: DamageEvent[] = [];
		let shown: number | null = null;

		for (const event of events) {
			if (event.kind !== "hud.changed" || event.hud === null) continue;

			if (shown !== null && event.hud.health < shown && event.seq > head) drops.push({ kind: "damage", from: shown, to: event.hud.health, seq: event.seq, time });
			shown = event.hud.health;
		}

		expect(seen).toEqual(drops);
	});
});

test("on hands over only the kinds asked for, in order, from after the call; nothing after stop, and ended is Ok", async () => {
	const world = new World();
	const run = await simRun(world);

	try {
		const sdk = connect(run.layout.socket);

		run.sim.chat.arrive("Alex", "before");
		await sdk.core.events.read({ cursor: unwrap(await sdk.core.events.read({ cursor: null })).cursor, waitMs: 2000 });
		const seen: string[] = [];

		const subscription = sdk.core.events.on(["chat", "damage"], async (event) => {
			await Bun.sleep(20);
			seen.push(event.kind === "chat" ? event.text : `${event.from} -> ${event.to}`);
		});

		await Bun.sleep(300);
		run.sim.chat.arrive("Alex", "one");
		run.sim.chat.arrive(null, "two");
		await Bun.sleep(400);
		world.health = 14;
		await Bun.sleep(600);
		subscription.stop();
		run.sim.chat.arrive("Alex", "after");
		world.health = 9;
		await Bun.sleep(600);

		expect(await subscription.ended).toEqual(Result.ok(undefined));
		expect(seen).toEqual(["one", "two", "20 -> 14"]);
	} finally {
		await run.stop();
	}
});

test("a handler's exception rejects ended", async () => {
	const run = await simRun();

	try {
		const sdk = connect(run.layout.socket);

		const subscription = sdk.core.events.on(["chat"], () => {
			throw new Error("handler failed");
		});

		await Bun.sleep(300);
		run.sim.chat.arrive("Alex", "hi");
		await expect(subscription.ended).rejects.toThrow("handler failed");
	} finally {
		await run.stop();
	}
});
