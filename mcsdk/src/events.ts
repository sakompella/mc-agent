import { Result } from "better-result";
import type { Observation, WaitFor, EventsArgs, EventsBatch, Events, Outcome } from "./public.ts";

type EventCall = (request: { kind: "events.read" } & EventsArgs) => Promise<Outcome<unknown>>;

export const createEvents = (call: EventCall): Events => {
	// SAFETY: hello checked the broker protocol; events.read answers with EventsBatch.
	const read: Events["read"] = async (args) => (await call({ kind: "events.read", ...args })).map((result) => result as EventsBatch);

	return Object.freeze({
		read,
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
