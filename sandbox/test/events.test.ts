import { expect, test } from "bun:test";
import { Result } from "better-result";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { systemClock } from "../src/bridge/clock.ts";
import { BridgePort } from "../src/bridge/bridge-port.ts";
import { World } from "./sim/world.ts";
import { connect } from "../../mcsdk/src/client.ts";
import { createEvents } from "../../mcsdk/src/events.ts";
import type { Hotbar, Outcome } from "../../mcsdk/src/public.ts";
import type { DamageEvent, EventsArgs, GameEvent, HotbarSlotEvent } from "../../mcsdk/src/public-events.ts";
import { EventStream } from "../src/events.ts";
import { gameEventIntake } from "../src/bridge/game-events.ts";
import { bootId } from "../src/bridge/ids.ts";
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

			for (let i = 1; i <= count; ++i) stream.append({ kind: "server", text: String(i) });

			const batch = await stream.read(cursor, 0);

			const first = Math.max(1, count - 1024 + 1);
			const missing = Math.max(0, first - cursor - 1);
			const gap = batch.events.filter((event) => event.kind === "gap");

			expect(gap).toHaveLength(missing > 0 ? 1 : 0);

			if (missing > 0) expect(gap[0]).toMatchObject({ from: cursor + 1, to: first - 1, seq: first - 1 });
			expect(batch.cursor).toBe(count);
			expect(batch.events.filter((event) => event.kind === "server").map((event) => event.seq)).toEqual(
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

		expect(reboot.events.find((event) => event.kind === "chat.gap")).toBeDefined();
		expect(reboot.events.find((event) => event.kind === "chat.gap")).not.toHaveProperty("lost");
		expect(reboot.events).toContainEqual(expect.objectContaining({ kind: "chat", text: "after reboot" }));
		const sequences = [...batch.events, ...overflow.events, ...reboot.events].map((event) => event.seq);

		expect(new Set(sequences).size).toBe(sequences.length);

		for (const event of reboot.events) expect(Number.isNaN(Date.parse(event.time))).toBe(false);
	} finally {
		await run.stop();
	}
});

test("the broker takes in the drawn caption rows as changes, reports a drop and a restart, and gives an observation the rows drawn now", async () => {
	const run = await simRun(new World(), { subtitles: true, reads: ["subtitles"] });

	try {
		const sdk = connect(run.layout.socket);
		const start = unwrap(await sdk.core.events.read({ cursor: 0 }));
		const rows = async () => unwrap(await sdk.core.observe({ reads: ["subtitles"] })).subtitles;

		expect(await rows()).toEqual([]);
		run.sim.captions.draw([{ text: "Zombie groans", cue: "left" }]);
		const first = unwrap(await sdk.core.events.read({ cursor: start.cursor, waitMs: 2000 }));

		expect(first.events).toContainEqual(expect.objectContaining({ kind: "subtitles.changed", rows: [{ text: "Zombie groans", cue: "left" }] }));
		expect(await rows()).toEqual([{ text: "Zombie groans", cue: "left" }]);
		run.sim.captions.draw([]);
		const gone = unwrap(await sdk.core.events.read({ cursor: first.cursor, waitMs: 2000 }));

		expect(gone.events).toContainEqual(expect.objectContaining({ kind: "subtitles.changed", rows: [] }));

		for (let i = 0; i < 100; ++i) run.sim.captions.draw([{ text: `sound ${i}` }]);
		const dropped = unwrap(await sdk.core.events.read({ cursor: gone.cursor, waitMs: 2000 }));

		expect(dropped.events).toContainEqual(expect.objectContaining({ kind: "subtitles.gap", lost: 36 }));
		run.sim.captions.reboot();
		run.sim.captions.draw([{ text: "Water flows", cue: "right" }]);
		const reboot = unwrap(await sdk.core.events.read({ cursor: dropped.cursor, waitMs: 2000 }));

		expect(reboot.events.find((event) => event.kind === "subtitles.gap")).toBeDefined();
		expect(reboot.events.find((event) => event.kind === "subtitles.gap")).not.toHaveProperty("lost");
		expect(reboot.events).toContainEqual(expect.objectContaining({ kind: "subtitles.changed", rows: [{ text: "Water flows", cue: "right" }] }));
	} finally {
		await run.stop();
	}
});

test("the broker puts the mod's hurt, whisper and connection events into the journal, and takes the events of a new boot whole", async () => {
	const run = await simRun(new World());

	try {
		const sdk = connect(run.layout.socket);
		const start = unwrap(await sdk.core.events.read({ cursor: 0 }));

		run.sim.modEvents.happen({ kind: "hurt", cause: "melee", amount: 3, attacker: { kind: "zombie", blocks: 2, side: "left" } });
		run.sim.modEvents.happen({ kind: "whisper", from: "Alex", to: "lamo_a", text: "hi", own: false });
		const first = unwrap(await sdk.core.events.read({ cursor: start.cursor, waitMs: 2000 }));

		expect(first.events).toContainEqual(expect.objectContaining({ kind: "hurt", cause: "melee", amount: 3, attacker: { kind: "zombie", blocks: 2, side: "left" } }));
		run.sim.modEvents.reboot();
		run.sim.modEvents.happen({ kind: "reconnected", attempts: 1 });
		const reboot = unwrap(await sdk.core.events.read({ cursor: first.cursor, waitMs: 2000 }));

		expect(reboot.events.map((event) => event.kind)).toContain("reconnected");
		expect(first.events).toContainEqual(expect.objectContaining({ kind: "whisper", from: "Alex", to: "lamo_a", text: "hi", own: false }));
	} finally {
		await run.stop();
	}
});

test("a run without the subtitles read has no caption events", async () => {
	const run = await simRun();

	try {
		const sdk = connect(run.layout.socket);
		const start = unwrap(await sdk.core.events.read({ cursor: 0 }));

		run.sim.captions.draw([{ text: "Zombie groans", cue: "left" }]);
		run.sim.chat.arrive("Alex", "hello");
		const batch = unwrap(await sdk.core.events.read({ cursor: start.cursor, waitMs: 2000 }));

		expect(batch.events.map((event) => event.kind)).toEqual(["chat"]);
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

test("one death screen is one death, however many times the game opens it again", async () => {
	let screen = { id: 42, kind: "death" };

	const server = Bun.serve({
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;

			if (path === "/chat") return Response.json({ boot: "test", oldest: 1, newest: 0, events: [] });

			if (path === "/screen") return Response.json({ screen_id: screen.id, screen: screen.kind, title: "You died!" });

			return new Response(null, { status: 503 });
		},
	});

	const stream = new EventStream(new BridgePort({ baseUrl: server.url.toString().replace(/\/$/, ""), token: "test", clock: systemClock }));

	try {
		await stream.start();
		const first = await stream.read(0, 0);
		screen = { id: 43, kind: "death" };
		const second = await stream.read(first.cursor, 2000);
		screen = { id: 44, kind: "world" };
		const third = await stream.read(second.cursor, 2000);
		screen = { id: 45, kind: "death" };
		await stream.read(third.cursor, 2000);
		const { events } = await stream.read(0, 0);

		expect(events.filter((event) => event.kind === "screen.changed").flatMap((event) => (event.kind === "screen.changed" ? [event.screen?.id] : []))).toEqual([42, 43, 44, 45]);
		expect(events.filter((event) => event.kind === "death")).toHaveLength(2);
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

/** Part of the mod's `GET /screen` body. */
/** The mod's screen JSON: its hotbar stacks have a durability only where the bar is drawn. */
type ModScreen = { screen: string; title?: string; hotbar?: { selected: number; slots: readonly ({ name: string; count: number; durability?: number } | null)[] } };

/** A bridge whose `/screen` answers `screen()`, read again on every poll. */
const screenServer = (screen: () => ModScreen) =>
	Bun.serve({
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;

			if (path === "/chat") return Response.json({ boot: "test", oldest: 1, newest: 0, events: [] });

			if (path === "/screen") return Response.json({ screen_id: 42, ...screen() });

			return new Response(null, { status: 503 });
		},
	});

test("the journal gets hotbar.changed with the hotbar before and after; a mod without the hotbar gives none", async () => {
	const empty = Array.from({ length: 9 }, () => null);
	let screen: ModScreen = { screen: "world" };
	const server = screenServer(() => screen);
	const stream = new EventStream(new BridgePort({ baseUrl: server.url.toString().replace(/\/$/, ""), token: "test", clock: systemClock }));

	try {
		await stream.start();
		const start = await stream.read(0, 0);

		expect(start.events.map((event) => event.kind)).not.toContain("hotbar.changed");
		const first: Hotbar = { selected: 0, slots: [{ name: "oak_log", count: 3 }, ...empty.slice(1)] };
		const second: Hotbar = { selected: 2, slots: [{ name: "oak_log", count: 2 }, ...empty.slice(1)] };

		const wire = (hotbar: Hotbar) => ({ selected: hotbar.selected, slots: hotbar.slots.map((stack) => (stack === null ? null : { name: stack.name, count: stack.count })) });

		screen = { screen: "world", hotbar: wire(first) };
		const shown = await stream.read(start.cursor, 1000);
		screen = { screen: "world", hotbar: wire(second) };
		const changed = await stream.read(shown.cursor, 1000);
		screen = { screen: "inventory", title: "Inventory" };
		const hidden = await stream.read(changed.cursor, 1000);

		expect([...shown.events, ...changed.events, ...hidden.events].flatMap((event) => (event.kind === "hotbar.changed" ? [[event.from, event.to]] : []))).toEqual([
			[undefined, first],
			[first, second],
			[second, undefined],
		]);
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

const HUD = { health: 20, hunger: 20, armor: 0, xpLevel: 0 };

test("property: on(['damage']) hands over each drop of the HUD's health after the call, from the last health shown before it, however the reads are batched", async () => {
	await hegel.testAsync(async (tc) => {
		/** -2 is a chat line, -1 a HUD not shown, and the rest the health a HUD shows. */
		const readings = tc.draw(gs.arrays(gs.integers({ minValue: -2, maxValue: 20 }), { maxSize: 40 }));
		const time = "2026-10-28T12:00:00.000Z";

		const events = readings.map((reading, i): GameEvent =>
			reading === -2
				? { kind: "chat", sender: "Alex", own: false, text: "hi", seq: i + 1, time }
				: { kind: "hud.changed", hud: reading === -1 ? undefined : { ...HUD, health: reading }, seq: i + 1, time },
		);

		const head = tc.draw(gs.integers({ minValue: 0, maxValue: events.length }));
		const seen: DamageEvent[] = [];
		const subscription = createEvents(fixedJournal(events, head, tc.draw(gs.integers({ minValue: 1, maxValue: 5 })))).on(["damage"], (damage) => void seen.push(damage));

		expect(await subscription.ended).toMatchObject({ status: "error", error: { kind: "ClientGone" } });
		const drops: DamageEvent[] = [];
		let shown: number | null = null;

		for (const event of events) {
			if (event.kind !== "hud.changed" || event.hud === undefined) continue;

			if (shown !== null && event.hud.health < shown && event.seq > head) drops.push({ kind: "damage", from: shown, to: event.hud.health, seq: event.seq, time });
			shown = event.hud.health;
		}

		expect(seen).toEqual(drops);
	});
});

const NAMES = ["oak_log", "cobblestone", "dirt"] as const;

test("property: on(['hotbar.slot']) hands over changes that, applied to the hotbar drawn before the call, give each hotbar drawn after it, however the reads are batched", async () => {
	await hegel.testAsync(async (tc) => {
		const time = "2026-10-28T12:00:00.000Z";
		/** null is a hotbar not drawn; a slot is empty, or a name and a count. */
		const slot = gs.oneOf(gs.just(null), gs.tuples(gs.sampledFrom([...NAMES]), gs.integers({ minValue: 1, maxValue: 64 })));
		const readings = tc.draw(gs.arrays(gs.oneOf(gs.just(null), gs.tuples(gs.arrays(slot, { minSize: 9, maxSize: 9 }), gs.integers({ minValue: 0, maxValue: 8 }))), { maxSize: 30 }));

		const hotbars = readings.map((reading): Hotbar | undefined =>
			reading === null ? undefined : { selected: reading[1], slots: reading[0].map((stack) => (stack === null ? null : { name: stack[0], count: stack[1] })) },
		);

		const events = hotbars.map((to, i): GameEvent => ({ kind: "hotbar.changed", from: hotbars[i - 1], to, seq: i + 1, time }));
		const head = tc.draw(gs.integers({ minValue: 0, maxValue: events.length }));
		const seen: HotbarSlotEvent[] = [];
		const subscription = createEvents(fixedJournal(events, head, tc.draw(gs.integers({ minValue: 1, maxValue: 5 })))).on(["hotbar.slot"], (change) => void seen.push(change));

		expect(await subscription.ended).toMatchObject({ status: "error", error: { kind: "ClientGone" } });
		const counts = (hotbar: Hotbar) => hotbar.slots.map((stack) => (stack === null ? new Map<string, number>() : new Map([[stack.name, stack.count]])));
		const drawn = hotbars.flatMap((hotbar, i) => (hotbar === undefined ? [] : [{ hotbar, seq: i + 1 }]));
		const base = drawn.findLast(({ seq }) => seq <= head) ?? drawn[0];

		if (base === undefined) return void expect(seen).toEqual([]);
		const held = counts(base.hotbar);

		for (const later of drawn.filter(({ seq }) => seq > base.seq)) {
			for (const change of seen.filter(({ seq }) => seq === later.seq)) {
				expect(change.from).not.toBe(change.to);
				expect(held[change.slot]?.get(change.item) ?? 0).toBe(change.from);

				if (change.to === 0) held[change.slot]?.delete(change.item);
				else held[change.slot]?.set(change.item, change.to);
			}

			expect(held).toEqual(counts(later.hotbar));
		}

		expect(seen.every(({ seq }) => seq > head && drawn.some((d) => d.seq === seq))).toBe(true);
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

		const subscription = sdk.core.events.on(["chat", "server", "damage"], async (event) => {
			await Bun.sleep(20);
			seen.push(event.kind === "chat" || event.kind === "server" ? event.text : `${event.from} -> ${event.to}`);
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

test("observations carry the hotbar, and on(['hotbar.slot']) sees a block come into it and leave it", async () => {
	const world = new World();
	const run = await simRun(world);

	try {
		const sdk = connect(run.layout.socket);
		const seen: string[] = [];
		const subscription = sdk.core.events.on(["hotbar.slot"], (change) => void seen.push(`${change.slot} ${change.item} ${change.from} -> ${change.to}`));

		await Bun.sleep(300);
		world.wood = 2;
		await Bun.sleep(600);
		expect(unwrap(await sdk.core.observe()).hotbar).toEqual({ selected: 0, slots: [{ name: "oak_log", count: 2 }, ...Array.from({ length: 8 }, () => null)] });
		world.wood = 0;
		await Bun.sleep(600);
		subscription.stop();

		expect(await subscription.ended).toEqual(Result.ok(undefined));
		expect(seen).toEqual(["0 oak_log 0 -> 2", "0 oak_log 2 -> 0"]);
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

test("a run's first read of the mod's events takes none, the later ones the events after the cursor, and a new boot all of its events", () => {
	const row = (seq: number) => ({ seq, event: { kind: "reconnected", attempts: seq } as const });
	const read = (boot: string, seqs: number[]) => ({ boot: bootId(boot), oldest: 1, newest: Math.max(0, ...seqs), events: seqs.map(row) });

	expect(gameEventIntake(null, read("a", [1, 2]))).toEqual([]);
	expect(gameEventIntake({ boot: bootId("a"), seq: 1 }, read("a", [3, 1, 2])).map((each) => each.seq)).toEqual([2, 3]);
	expect(gameEventIntake({ boot: bootId("a"), seq: 5 }, read("b", [2, 1])).map((each) => each.seq)).toEqual([1, 2]);
});
