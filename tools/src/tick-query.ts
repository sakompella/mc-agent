import { Clock, Console, Duration, Effect, Layer } from "effect";
import { Argument, Command } from "effect/cli";
import { Rcon, rconTarget } from "./rcon.ts";
import { Sets } from "./site.ts";
import { CHECKOUT, runTool } from "./tool.ts";

/** The mean, P50, P95, P99 and, when the answer ends with it, the sample size of one `tick query` answer. */
export const WINDOW = /Average time per tick: ([\d.]+)ms.*?P50: ([\d.]+)ms P95: ([\d.]+)ms P99: ([\d.]+)ms(?:[.,] [Ss]ample: (\d+))?/s;

/** The mean, P50, P95 and P99 tick times (ms) of one `tick query` answer. */
export const parseWindow = (answer: string): readonly [number, number, number, number] | undefined => {
	const match = WINDOW.exec(answer);

	return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
};

const mean = (values: ReadonlyArray<number>): number | null => (values.length === 0 ? null : Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 1000) / 1000);

/** `tick query` reports the last 100 ticks (5 s), so windows of that period do not overlap. */
export const sample = (seconds: number, periodSeconds: number) =>
	Effect.gen(function* () {
		const rcon = yield* Rcon;
		const end = (yield* Clock.currentTimeMillis) + seconds * 1000;
		const rows: Array<readonly [number, number, number, number]> = [];

		while ((yield* Clock.currentTimeMillis) < end) {
			yield* Effect.sleep(Duration.seconds(periodSeconds));

			const row = parseWindow(yield* rcon.command("tick query"));

			if (row !== undefined) rows.push(row);
		}

		const p99 = rows.map((row) => row[3]);

		return {
			windows: rows.length,
			mean_ms: mean(rows.map((row) => row[0])),
			p50_ms: mean(rows.map((row) => row[1])),
			p95_ms: mean(rows.map((row) => row[2])),
			p99_ms_mean: mean(p99),
			p99_ms_max: rows.length === 0 ? null : Math.max(...p99),
		};
	});

if (import.meta.main) {
	const command = Command.make("tick-query", { seconds: Argument.Finite("seconds").pipe(Argument.withDefault(60)), period: Argument.Finite("period").pipe(Argument.withDefault(5)) }, (args) =>
		Effect.gen(function* () {
			const set = yield* (yield* Sets).selected;
			const summary = yield* sample(args.seconds, args.period).pipe(Effect.provide(Layer.unwrap(Effect.map(rconTarget(set, CHECKOUT), (found) => Rcon.layer(found)))));

			yield* Console.log(JSON.stringify(summary));
		}).pipe(Effect.provide(Sets.layer(CHECKOUT, process.env))),
	);

	runTool(Command.run(command, { version: "0.0.0" }));
}
