import { Result } from "better-result";
import type { DamageEvent, Observation, WaitFor, EventsArgs, EventsBatch, Events, GameEvent, Hotbar, HotbarCount, HotbarSlotEvent, Outcome } from "./public.ts";

type EventCall = (request: { kind: "events.read" } & EventsArgs) => Promise<Outcome<unknown>>;

/** The health the HUD last showed, null before it showed one, and the drop the last event showed from the health before it, if any. */
type HealthSeen = { health: number | null; damage: DamageEvent | null };

/** What the HUD has shown after `event`, given it last showed `health`: a `hud.changed` with lower health is a drop. */
export const damageAfter = (health: number | null, event: GameEvent): HealthSeen => {
	if (event.kind !== "hud.changed" || event.hud === undefined) return { health, damage: null };
	const to = event.hud.health;

	return { health: to, damage: health !== null && to < health ? { kind: "damage", from: health, to, seq: event.seq, time: event.time } : null };
};

/** The hotbar last drawn, null before one was, and the slot changes the last event showed from the one drawn before it. */
type HotbarSeen = { hotbar: Hotbar | null; changes: HotbarSlotEvent[] };

/** What the hotbar has shown after `event`, given it last showed `hotbar`: a `hotbar.changed` that draws a hotbar gives a change for each item whose count in a slot differs. */
export const hotbarSlotsAfter = (hotbar: Hotbar | null, event: GameEvent): HotbarSeen => {
	if (event.kind !== "hotbar.changed" || event.to === undefined) return { hotbar, changes: [] };

	if (hotbar === null) return { hotbar: event.to, changes: [] };

	return { hotbar: event.to, changes: hotbarCounts(hotbar, event.to).map((count) => ({ kind: "hotbar.slot", ...count, seq: event.seq, time: event.time })) };
};

/** Each item whose count in a hotbar slot differs between two hotbars, 0 when the item is not there: a slot whose item changed gives one for the item that left and one for the one that came. */
export const hotbarCounts = (from: Hotbar, to: Hotbar): HotbarCount[] => {
	const count = (slot: number, item: string, was: number, is: number): HotbarCount => ({ slot, item, from: was, to: is });

	return to.slots.flatMap((now, slot) => {
		const before = from.slots[slot] ?? null;

		if (before !== null && now !== null && before.name === now.name) return before.count === now.count ? [] : [count(slot, now.name, before.count, now.count)];

		return [...(before === null ? [] : [count(slot, before.name, before.count, 0)]), ...(now === null ? [] : [count(slot, now.name, 0, now.count)])];
	});
};

export const createEvents = (call: EventCall): Events => {
	// SAFETY: hello checked the broker protocol; events.read answers with EventsBatch.
	const read: Events["read"] = async (args) => (await call({ kind: "events.read", ...args })).map((result) => result as EventsBatch);

	const on: Events["on"] = (kinds, handler) => {
		const wanted = new Set<string>(kinds);
		const stopped = Promise.withResolvers<null>();
		let running = true;

		const follow = async (): Promise<Outcome<void>> => {
			const head = await read({ cursor: null });

			if (head.isErr()) return Result.err(head.error);
			let cursor = 0;
			let health: number | null = null;
			let hotbar: Hotbar | null = null;

			while (running) {
				const batch = await Promise.race([read({ cursor, waitMs: 5000 }), stopped.promise]);

				if (batch === null) break;

				if (batch.isErr()) return Result.err(batch.error);
				cursor = batch.value.cursor;

				for (const event of batch.value.events) {
					const after = damageAfter(health, event);
					const slots = hotbarSlotsAfter(hotbar, event);

					health = after.health;
					hotbar = slots.hotbar;

					for (const seen of [event, ...(after.damage === null ? [] : [after.damage]), ...slots.changes]) {
						if (!running || seen.seq <= head.value.cursor || !wanted.has(seen.kind)) continue;

						// SAFETY: `wanted` holds the kinds `K` the handler takes, so an event of one of them is one of `Extract<SubscribedEvent, { kind: K }>`.
						await handler(seen as Parameters<typeof handler>[0]);
					}
				}
			}

			return Result.ok(undefined);
		};

		return Object.freeze({
			stop: () => {
				running = false;
				stopped.resolve(null);
			},
			ended: follow(),
		});
	};

	return Object.freeze({
		read,
		on,
		async *stream({ cursor = 0 } = {}) {
			for (;;) {
				const result = await read({ cursor, waitMs: 5000 });

				if (result.isErr()) {
					yield Result.err(result.error);

					return;
				}

				cursor = result.value.cursor;

				for (const event of result.value.events) yield Result.ok(event);
			}
		},
	});
};

const OBSERVE_INTERVAL_MS = 250;

export const createWaitFor =
	(events: Events, observe: () => Promise<Outcome<Observation>>): WaitFor =>
	async (predicate, { timeoutMs }) => {
		if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) return Result.err({ kind: "BadArgument", phase: "validation", field: "timeoutMs", message: "timeoutMs must be a nonnegative safe integer" });
		const until = performance.now() + timeoutMs;
		const initial = await events.read({ cursor: null });

		if (initial.isErr()) return Result.err(initial.error);
		let cursor = initial.value.cursor;
		let nextObservation = 0;

		while (performance.now() < until) {
			if (performance.now() >= nextObservation) {
				const seen = await observe();

				if (seen.isErr()) return Result.err(seen.error);
				nextObservation = performance.now() + OBSERVE_INTERVAL_MS;

				if (performance.now() < until && (await predicate({ kind: "observation", observation: seen.value })) && performance.now() < until) return Result.ok({ held: true });
			}

			const batch = await events.read({ cursor, waitMs: Math.max(0, Math.ceil(Math.min(until, nextObservation) - performance.now())) });

			if (batch.isErr()) return Result.err(batch.error);
			cursor = batch.value.cursor;

			for (const event of batch.value.events) {
				if (performance.now() >= until) break;

				if ((await predicate({ kind: "event", event })) && performance.now() < until) return Result.ok({ held: true });
			}
		}

		return Result.ok({ held: false });
	};
