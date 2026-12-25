import { expect, test } from "bun:test";
import { Result } from "better-result";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { World } from "./sim/world.ts";
import { connect } from "../../mcsdk/src/client.ts";
import { createEvents } from "../../mcsdk/src/events.ts";
import type { Hotbar, Outcome } from "../../mcsdk/src/public.ts";
import type { DamageEvent, EventsArgs, GameEvent, HotbarSlotEvent } from "../../mcsdk/src/public-events.ts";
import { simRun } from "./support.ts";

const unwrap = <T>(value: Result<T, unknown>): T => value.unwrap();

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

test("a stopped subscription no longer keeps the program running, though its last read still waits (#344)", async () => {
	const run = await simRun(new World([], { autoRespawnMs: null }));
	const program = `import { connect } from "${new URL("../../mcsdk/src/client.ts", import.meta.url).pathname}"; const sub = connect("${run.layout.socket}").core.events.on(["chat"], () => {}); await Bun.sleep(300); sub.stop(); await sub.ended; console.log("stopped");`;

	try {
		const started = performance.now();
		const child = Bun.spawn([process.execPath, "-e", program], { stdout: "pipe", stderr: "inherit" });

		expect(await new Response(child.stdout).text()).toBe("stopped\n");
		expect(await child.exited).toBe(0);
		expect(performance.now() - started).toBeLessThan(3000);
	} finally {
		await run.stop();
	}
}, 20_000);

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
