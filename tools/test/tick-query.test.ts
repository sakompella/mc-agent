import { expect, test } from "bun:test";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { Rcon } from "../src/rcon.ts";
import { parseWindow, sample } from "../src/tick-query.ts";

const answer = (mean: number, p50: number, p95: number, p99: number): string =>
	`Target tick rate: 20.0 per second.\nAverage time per tick: ${mean}ms (Target: 50.0ms) Percentiles - P50: ${p50}ms P95: ${p95}ms P99: ${p99}ms, sample: 100`;

test("a tick query answer reads as mean, P50, P95 and P99", () => {
	expect(parseWindow(answer(2.5, 2, 4, 9.5))).toEqual([2.5, 2, 4, 9.5]);
	expect(
		parseWindow("The game is running normallyTarget tick rate: 20.0 per second.\nAverage time per tick: 1.1ms (Target: 50.0ms)Percentiles: P50: 0.7ms P95: 3.3ms P99: 12.0ms. Sample: 100"),
	).toEqual([1.1, 0.7, 3.3, 12]);
	expect(parseWindow("Server is sprinting")).toBeUndefined();
});

test("windows average, the worst P99 is kept, and an answer that is not a window is skipped", async () => {
	const answers = [answer(2, 1, 3, 10), "Server is sprinting", answer(4, 3, 5, 20)];
	let asked = 0;

	const rcon = Layer.succeed(Rcon, { command: () => Effect.succeed(answers[asked++] ?? "") });

	const summary = await Effect.runPromise(
		Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(sample(15, 5));

			yield* TestClock.adjust("15 seconds");

			return yield* Fiber.join(fiber);
		}).pipe(Effect.provide(rcon), Effect.provide(TestClock.layer()), Effect.scoped),
	);

	expect(summary).toEqual({ windows: 2, mean_ms: 3, p50_ms: 2, p95_ms: 4, p99_ms_mean: 15, p99_ms_max: 20 });
});
