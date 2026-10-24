import type { Hud, Observation, Outcome, ScreenKind } from "./types.ts";

export type EventBody =
	| { kind: "chat"; sender: string | null; own: boolean; text: string }
	| { kind: "chat.gap"; lost: number | null }
	| { kind: "screen.changed"; screen: { kind: ScreenKind; title: string | null; id: number | null } | null }
	| { kind: "hud.changed"; hud: Hud | null }
	| { kind: "death" }
	| { kind: "control.granted"; execution: string }
	| { kind: "control.lost"; execution: string; reason: "preempted" | "ended" | "paused" }
	| { kind: "gap"; from: number; to: number };

export type GameEvent = EventBody & { seq: number; time: string };

export type EventsArgs = { cursor: number | null; waitMs?: number };

export type EventsBatch = { cursor: number; events: GameEvent[] };

export type Events = {
	read(args: EventsArgs): Promise<Outcome<EventsBatch>>;
	stream(args?: { cursor?: number }): AsyncGenerator<Outcome<GameEvent>>;
};

export type WaitInput = { kind: "event"; event: GameEvent } | { kind: "observation"; observation: Observation };

export type WaitFor = (predicate: (input: WaitInput) => boolean | Promise<boolean>, options: { timeoutMs: number }) => Promise<Outcome<{ held: boolean }>>;

type EventCall = (request: { kind: "events.read" } & EventsArgs) => Promise<{ ok: true; result: unknown } | { ok: false; error: Extract<Outcome<never>, { ok: false }>["error"] }>;

export const createEvents = (call: EventCall): Events => {
	const read: Events["read"] = async (args) => {
		const answer = await call({ kind: "events.read", ...args });

		// SAFETY: hello checked the broker protocol; events.read answers with EventsBatch.
		return answer.ok ? { ok: true, value: answer.result as EventsBatch } : answer;
	};

	return Object.freeze({
		read,
		async *stream({ cursor = 0 } = {}) {
			for (;;) {
				const result = await read({ cursor, waitMs: 5000 });

				if (!result.ok) {
					yield result;

					return;
				}

				cursor = result.value.cursor;

				for (const event of result.value.events) yield { ok: true as const, value: event };
			}
		},
	});
};

const OBSERVE_INTERVAL_MS = 250;

export const createWaitFor = (events: Events, observe: () => Promise<Outcome<Observation>>): WaitFor => async (predicate, { timeoutMs }) => {
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) return { ok: false, error: { kind: "BadArgument", phase: "validation", field: "timeoutMs", message: "timeoutMs must be a nonnegative safe integer" } };
	const until = performance.now() + timeoutMs;
	const initial = await events.read({ cursor: null });

	if (!initial.ok) return initial;
	let cursor = initial.value.cursor;
	let nextObservation = 0;

	while (performance.now() < until) {
		if (performance.now() >= nextObservation) {
			const seen = await observe();

			if (!seen.ok) return seen;
			nextObservation = performance.now() + OBSERVE_INTERVAL_MS;

			if (performance.now() < until && await predicate({ kind: "observation", observation: seen.value }) && performance.now() < until) return { ok: true, value: { held: true } };
		}

		const batch = await events.read({ cursor, waitMs: Math.max(0, Math.ceil(Math.min(until, nextObservation) - performance.now())) });

		if (!batch.ok) return batch;
		cursor = batch.value.cursor;

		for (const event of batch.value.events) {
			if (performance.now() >= until) break;

			if (await predicate({ kind: "event", event }) && performance.now() < until) return { ok: true, value: { held: true } };
		}
	}

	return { ok: true, value: { held: false } };
};
