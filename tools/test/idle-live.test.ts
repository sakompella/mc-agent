import { expect, test } from "bun:test";
import net from "node:net";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Effect, Exit, Layer } from "effect";
import { measure, parseTickQuery, type Sample, summarize } from "../src/idle-live.ts";
import { Remote } from "../src/remote.ts";
import { scriptedRcon } from "../src/testing/scripted-rcon.ts";

const answer = (mean: number, p99: number): string =>
	`Target tick rate: 20.0 per second.\nAverage time per tick: ${mean}ms (Target: 50.0ms)\nPercentiles: P50: 2ms P95: 4ms P99: ${p99}ms. Sample: 100`;

test("a tick query answer reads as its window, and an answer that is not one stops the run", async () => {
	expect(await Effect.runPromise(parseTickQuery(answer(2.5, 9.5)))).toEqual({ avg: 2.5, p50: 2, p95: 4, p99: 9.5, ticks: 100 });
	expect(Exit.isFailure(await Effect.runPromiseExit(parseTickQuery("Server is sprinting")))).toBe(true);
});

test("the summary is the mean of the windows, the worst tail and the largest memory", () => {
	hegel.test((tc) => {
		const samples = tc.draw(
			gs.arrays(
				gs.record({
					avg: gs.floats({ minValue: 0, maxValue: 50, allowNan: false }),
					p50: gs.floats({ minValue: 0, maxValue: 50, allowNan: false }),
					p95: gs.floats({ minValue: 0, maxValue: 50, allowNan: false }),
					p99: gs.floats({ minValue: 0, maxValue: 50, allowNan: false }),
					ticks: gs.just(100),
					rss_mb: gs.floats({ minValue: 0, maxValue: 8000, allowNan: false }),
					cpu_pct: gs.floats({ minValue: 0, maxValue: 400, allowNan: false }),
				}),
				{ minSize: 1, maxSize: 12 },
			),
		);

		const summary = summarize(samples);
		const avgs = samples.map((sample: Sample) => sample.avg);

		expect(summary.windows).toBe(samples.length);
		expect(summary.mspt_avg).toBeGreaterThanOrEqual(Math.min(...avgs));
		expect(summary.mspt_avg).toBeLessThanOrEqual(Math.max(...avgs));
		expect(summary.mspt_p99_worst).toBe(Math.max(...samples.map((sample: Sample) => sample.p99)));
		expect(summary.mspt_p99_worst).toBeGreaterThanOrEqual(summary.mspt_p99_mean);
		expect(summary.rss_mb_max).toBe(Math.max(...samples.map((sample: Sample) => sample.rss_mb)));
	});
});

test("each window is one tick query and one look at the server's process, and the result says where the server runs", async () => {
	const listener = net.createServer((connection) => connection.end());

	const port = await new Promise<number>((resolve) =>
		listener.listen(0, "127.0.0.1", () => {
			// SAFETY: a server listening on a TCP port reports an AddressInfo.
			resolve((listener.address() as net.AddressInfo).port);
		}),
	);

	let ticks = 0;
	let looks = 0;

	const rcon = scriptedRcon(() => answer(2 + ticks++, 10));

	const remote = Layer.succeed(
		Remote,
		Remote.of({
			run: () => Effect.sync(() => ({ stdout: `00:0${looks++} 2048`, stderr: "", exitCode: 0 })),
			read: (_, path) => Effect.succeed(path.endsWith("/server/run.pid") ? "4242\n" : ""),
		}),
	);

	const result = await Effect.runPromise(
		measure({ durationSeconds: 0.35, windowSeconds: 0.1, pings: 2, tag: "-test", address: { host: "127.0.0.1", port }, serverDir: "/srv/lamo", remote: true }).pipe(
			Effect.provide(Layer.mergeAll(rcon.layer, remote)),
		),
	);

	listener.close();
	expect(result).toMatchObject({ variant: "paper", scene: "idle-client-connected-test", server: "vm", tcp_rtt_ms: { n: 2 }, summary: { windows: 3, rss_mb_max: 2 } });
	expect(result.samples.map((sample) => [sample.avg, sample.ticks, sample.rss_mb])).toEqual([
		[3, 100, 2],
		[4, 100, 2],
		[5, 100, 2],
	]);
	expect(rcon.commands).toEqual(["tick query", "tick query", "tick query", "tick query"]);
	expect(looks).toBe(4);
});
