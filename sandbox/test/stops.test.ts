import { describe, expect, test } from "bun:test";
import { openStops } from "../src/stops.ts";

/** Stops on a clock the test moves, each nudge answered as `send` says; `at` is when each nudge came. */
const stopsAt = (send: () => boolean = () => true) => {
	let now = 0;
	const at: number[] = [];

	const stops = openStops(
		() => {
			at.push(now);

			return send();
		},
		undefined,
		() => now,
	);

	return {
		stops,
		at,
		pass: (ms: number) => {
			now += ms;
		},
		turn: () => {
			stops.begin()();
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
});
