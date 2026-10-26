import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Clock, Duration, Effect, FileSystem, Option, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { Bridge } from "./bridge.ts";
import { lastGcPause, processUse } from "./host-stats.ts";
import { Remote } from "./remote.ts";
import { GameSet, Sets } from "./site.ts";
import { CHECKOUT, fail, runTool } from "./tool.ts";

/** The bridge's frame statistics since the last reset (mod/README.md, `GET /stats`). */
const Stats = Schema.Struct({
	mean_fps: Schema.optional(Schema.Number),
	frame_time_p50_ms: Schema.optional(Schema.Number),
	frame_time_p95_ms: Schema.optional(Schema.Number),
	frame_time_p99_ms: Schema.optional(Schema.Number),
	frame_time_max_ms: Schema.optional(Schema.Number),
	frames: Schema.optional(Schema.Number),
});

const Reset = Schema.Struct({});

const round = (value: number, places: number): number => Math.round(value * 10 ** places) / 10 ** places;

export interface SoakOptions {
	readonly minutes: number;
	readonly windowSeconds: number;
	readonly out: string;
	readonly gcLog: string;
	/** The game's process; found by its command line when not given. */
	readonly pid?: number;
}

/** The game on a Mac: java started with the hidden-mode flag. */
const findGame = Effect.gen(function* () {
	const remote = yield* Remote;
	const found = yield* remote.run("client", `pgrep -f '^${homedir()}/Library/Java/.*/bin/java .*lamo.hidden=true'`);
	const pid = Number(found.stdout.trim().split(/\s+/)[0]);

	return Number.isInteger(pid) && pid > 0 ? pid : yield* fail("frame-soak", "no hidden client running; start it with tools/mc.sh up, or give --pid");
});

/** Appends one JSON line to `options.out` every window: frames per second and frame-time percentiles from the bridge, and the game's CPU, memory and last GC pause. Only resets the bridge's frame statistics. */
export const soak = (options: SoakOptions) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const bridge = yield* Bridge;
		const pid = options.pid ?? (yield* findGame);

		yield* fs.makeDirectory(dirname(options.out), { recursive: true });
		yield* bridge.call("/stats/reset", Reset, {});

		const start = yield* Clock.currentTimeMillis;
		const end = start + options.minutes * 60_000;
		let before = (yield* processUse("client", pid)).cpuSeconds;

		while ((yield* Clock.currentTimeMillis) < end) {
			yield* Effect.sleep(Duration.seconds(options.windowSeconds));

			const stats = yield* bridge.call("/stats", Stats);

			yield* bridge.call("/stats/reset", Reset, {});

			const now = yield* Clock.currentTimeMillis;
			const use = yield* processUse("client", pid);
			const log = yield* fs.readFileString(options.gcLog).pipe(Effect.orElseSucceed(() => ""));

			const row = {
				t_s: round((now - start) / 1000, 1),
				fps: round(stats.mean_fps ?? 0, 1),
				p50_ms: stats.frame_time_p50_ms ?? null,
				p95_ms: stats.frame_time_p95_ms ?? null,
				p99_ms: stats.frame_time_p99_ms ?? null,
				max_ms: stats.frame_time_max_ms ?? null,
				frames: stats.frames ?? null,
				cpu_pct: round((100 * (use.cpuSeconds - before)) / options.windowSeconds, 1),
				rss_mb: Math.trunc(use.rssMb),
				last_gc: lastGcPause(log) ?? null,
			};

			before = use.cpuSeconds;
			yield* fs.writeFileString(options.out, `${JSON.stringify(row)}\n`, { flag: "a" });
		}
	});

if (import.meta.main) {
	const command = Command.make(
		"frame-soak",
		{
			minutes: Flag.Finite("minutes").pipe(Flag.withDefault(60)),
			window: Flag.Finite("window").pipe(Flag.withDefault(10), Flag.withDescription("seconds per window")),
			out: Flag.String("out").pipe(Flag.withDescription("the JSON lines file, e.g. logs/soak/<name>.jsonl")),
			gcLog: Flag.String("gc-log").pipe(Flag.optional),
			pid: Flag.Int("pid").pipe(Flag.optional, Flag.withDescription("the game's process id, when it is not a hidden client of a Mac")),
		},
		(flags) =>
			Effect.gen(function* () {
				const sets = yield* Sets;
				const set = yield* sets.selected;
				const local = new GameSet({ ...set, serverSsh: undefined, clientSsh: undefined });

				yield* soak({
					minutes: flags.minutes,
					windowSeconds: flags.window,
					out: resolve(flags.out),
					gcLog: Option.getOrElse(flags.gcLog, () => join(CHECKOUT, "run", set.isDefault ? "logs" : `client/${set.player}/logs`, "client-gc.log")),
					pid: Option.getOrUndefined(flags.pid),
				}).pipe(Effect.provide(Bridge.layer(set)), Effect.provide(Remote.layer(local)));
			}).pipe(Effect.provide(Sets.layer(CHECKOUT, process.env)), Effect.provide(FetchHttpClient.layer)),
	);

	runTool(Command.run(command, { version: "0.0.0" }));
}
