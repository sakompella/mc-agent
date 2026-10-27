import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { BunServices } from "@effect/platform-bun";
import { Clock, Effect, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { FetchHttpClient } from "effect/http";
import { Bridge } from "../src/bridge.ts";
import { soak } from "../src/frame-soak.ts";
import { lastGcPause, psSeconds } from "../src/host-stats.ts";
import { Remote } from "../src/remote.ts";
import { fakeMod } from "../src/testing/fake-control.ts";
import { fixtureSet } from "../src/testing/fixture-set.ts";

const scratch = mkdtempSync(join(tmpdir(), "soak-"));

test("ps times read as seconds, with days, hours and fractions", () => {
	hegel.test((tc) => {
		const [days, hours, minutes, seconds] = [
			tc.draw(gs.integers({ minValue: 0, maxValue: 30 })),
			tc.draw(gs.integers({ minValue: 0, maxValue: 23 })),
			tc.draw(gs.integers({ minValue: 0, maxValue: 59 })),
			tc.draw(gs.integers({ minValue: 0, maxValue: 59 })),
		];

		const pad = (value: number): string => String(value).padStart(2, "0");

		expect(psSeconds(`${pad(minutes)}:${pad(seconds)}`)).toBe(minutes * 60 + seconds);
		expect(psSeconds(`${pad(hours)}:${pad(minutes)}:${pad(seconds)}`)).toBe(hours * 3600 + minutes * 60 + seconds);
		expect(psSeconds(`${days}-${pad(hours)}:${pad(minutes)}:${pad(seconds)}`)).toBe(days * 86_400 + hours * 3600 + minutes * 60 + seconds);
	});

	expect(psSeconds("00:01.50")).toBe(1.5);
});

test("the last GC pause is the end of the last Pause line in the log's tail", () => {
	const log = "[1][info][gc] GC(1) Pause Young 4M->1M 1.0ms\n[2][info][gc] GC(2) Concurrent Mark\n[3][info][gc] GC(3) Pause Remark 2.5ms\n[4][info][gc] GC(4) Concurrent Cleanup\n";

	expect(lastGcPause(log)).toBe("GC(3) Pause Remark 2.5ms");
	expect(lastGcPause("nothing here\n")).toBeUndefined();
});

test("each window appends the bridge's frame statistics and the game's use of the machine, then resets the statistics", async () => {
	const out = join(scratch, "soak", "run.jsonl");
	const log = join(scratch, "gc.log");

	await Bun.write(log, "[1][info][gc] GC(1) Pause Young 1.0ms\n");
	await Bun.write(join(scratch, "token"), "token\n");
	await Effect.gen(function* () {
		const mod = yield* fakeMod();
		const set = fixtureSet({ bridgeUrl: mod.url, bridgeTokenFile: join(scratch, "token") });

		let samples = 0;

		const sampler = Layer.succeed(
			Remote,
			Remote.of({
				run: () => Effect.sync(() => ({ stdout: `00:0${samples++} 2048`, stderr: "", exitCode: 0 })),
				read: () => Effect.die("unused"),
			}),
		);

		mod.statsAre({ mean_fps: 59.94, frame_time_p50_ms: 16, frame_time_p95_ms: 20, frame_time_p99_ms: 25, frame_time_max_ms: 40, frames: 600 });
		const clock = yield* TestClock.make();
		const liveBridge = yield* Bridge.pipe(Effect.provide(Bridge.layer(set)));
		const bridge = Layer.succeed(Bridge, Bridge.of({ ...liveBridge, call: (path, answer, body) => clock.withLive(liveBridge.call(path, answer, body)) }));

		yield* soak({ minutes: 2 / 60, windowSeconds: 1, out, gcLog: log, pid: 42 }).pipe(
			Effect.provide(bridge),
			Effect.provide(sampler),
			Effect.provideService(Clock.Clock, { ...clock, sleep: (duration) => clock.adjust(duration) }),
		);
		expect(mod.resets()).toBe(3);
		expect(samples).toBe(3);
	}).pipe(Effect.provide(FetchHttpClient.layer), Effect.provide(BunServices.layer), Effect.scoped, Effect.runPromise);

	const Row = Schema.Struct({
		fps: Schema.Number,
		p50_ms: Schema.Number,
		p95_ms: Schema.Number,
		p99_ms: Schema.Number,
		max_ms: Schema.Number,
		frames: Schema.Number,
		last_gc: Schema.String,
		rss_mb: Schema.Number,
		cpu_pct: Schema.Number,
	});

	const rows = readFileSync(out, "utf8")
		.trim()
		.split("\n")
		.map((line) => Schema.decodeUnknownSync(Schema.fromJsonString(Row))(line));

	expect(rows).toHaveLength(2);
	expect(rows[0]).toMatchObject({ fps: 59.9, p50_ms: 16, p95_ms: 20, p99_ms: 25, max_ms: 40, frames: 600, last_gc: "GC(1) Pause Young 1.0ms" });
	expect(rows.map((row) => [row.rss_mb, row.cpu_pct])).toEqual([
		[2, 100],
		[2, 100],
	]);
});
