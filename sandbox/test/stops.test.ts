import { describe, expect, test } from "bun:test";
import { type NudgePacing, openStops } from "../src/stops.ts";

/** Stops on a clock the test moves, each nudge answered as `send` says, with `pacing` if given; `at` is when each nudge came. `reply` is a turn with replies that make tool calls or not. */
const stopsAt = (send: () => boolean = () => true, pacing?: NudgePacing) => {
	let now = 0;
	const at: number[] = [];
	const timers: { due: number; run: () => void }[] = [];

	const stops = openStops(
		() => {
			at.push(now);

			return send();
		},
		{
			now: () => now,
			pacing,
			later: (ms, run) => {
				const timer = { due: now + ms, run };

				timers.push(timer);

				return () => timers.splice(timers.indexOf(timer), 1);
			},
		},
	);

	const pass = (ms: number): void => {
		now += ms;

		for (const timer of timers.filter(({ due }) => due <= now)) {
			timers.splice(timers.indexOf(timer), 1);
			timer.run();
		}
	};

	return {
		stops,
		at,
		pass,
		turn: () => {
			stops.begin()();
		},
		reply: (...toolCalls: boolean[]) => {
			const release = stops.begin();

			for (const calls of toolCalls) stops.replied(calls);
			release();
		},
	};
};

describe("the stops of a run", () => {
	test("a turn that ends with nothing running is a stop, nudged at once, and its time counts until the next turn", () => {
		const { stops, at, pass, turn } = stopsAt();

		pass(1_000);
		turn();
		pass(5_000);
		turn();

		expect(at).toEqual([1_000, 6_000]);
		expect(stops.stoppedMs()).toBe(5_000);
	});

	test("every stop is nudged at once, however many come in a row", () => {
		const { stops, at, turn } = stopsAt();

		for (let i = 0; i < 50; i++) turn();

		expect(stops.sent()).toBe(50);
		expect(at).toHaveLength(50);
	});

	test("a running bash command or a connected program keeps the run from a stop until it ends", () => {
		const { stops, at, pass, turn } = stopsAt();
		const bash = stops.begin();

		turn();
		pass(1_000);
		stops.executions(1);
		bash();
		pass(1_000);
		stops.executions(0);

		expect(at).toEqual([2_000]);
		expect(stops.stoppedMs()).toBe(0);
	});

	test("a pending one-shot heartbeat keeps the run from a stop until it fires or is cancelled", () => {
		const { stops, at, pass, turn } = stopsAt();

		stops.heartbeats(2);
		turn();
		pass(1_000);
		stops.heartbeats(1);
		pass(1_000);
		stops.heartbeats(0);

		expect(at).toEqual([2_000]);
		expect(stops.stoppedMs()).toBe(0);
	});

	test("a pause is no stop: a turn that ends while the run is paused is nudged at the resume, and the pause is not stopped time", () => {
		const { stops, at, pass, turn } = stopsAt();

		stops.paused(true);
		turn();
		pass(5_000);
		stops.paused(false);
		pass(1_000);

		expect(at).toEqual([5_000]);
		expect(stops.stoppedMs()).toBe(1_000);
	});

	test("a nudge that could not be sent is not counted, and none is asked for after stop", () => {
		let send = false;
		const { stops, at, turn } = stopsAt(() => send);

		turn();
		send = true;
		turn();
		stops.stop();
		turn();

		expect(at).toHaveLength(2);
		expect(stops.sent()).toBe(1);
	});

	test("with pacing, after that many text-only replies in a row a stop is nudged only once it has lasted the wait, and a reply with a tool call nudges at once again", () => {
		const { at, pass, reply } = stopsAt(undefined, { after: 2, waitMs: 30_000 });

		reply(false);
		pass(1_000);
		reply(false);
		pass(29_000);
		expect(at).toEqual([0]);
		pass(1_000);
		expect(at).toEqual([0, 31_000]);
		reply(true);

		expect(at).toEqual([0, 31_000, 31_000]);
	});

	test("with pacing, what ends a waiting stop first takes the place of its nudge", () => {
		const { stops, at, pass, reply } = stopsAt(undefined, { after: 1, waitMs: 30_000 });

		reply(false);
		pass(10_000);
		stops.executions(1);
		pass(60_000);
		expect(at).toEqual([]);
		stops.executions(0);
		pass(29_000);
		expect(at).toEqual([]);
		pass(1_000);

		expect(at).toEqual([100_000]);
	});

	test("with pacing, a turn that made a tool call and then replied in text counts as a turn with tool calls: its stop is nudged at once", () => {
		const { at, reply } = stopsAt(undefined, { after: 1, waitMs: 30_000 });

		reply(true, false);
		reply(true, false);

		expect(at).toEqual([0, 0]);
	});
});
