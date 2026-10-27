import { createConnection } from "node:net";
import { join } from "node:path";
import { fmean, median } from "@lamo/core/python-numbers";
import { Clock, Console, Effect, FileSystem } from "effect";
import { Command, Flag } from "effect/cli";
import { Remote } from "./remote.ts";
import { processUse } from "./host-stats.ts";
import { stamp } from "./local-time.ts";
import { Rcon, rconTarget } from "./rcon.ts";
import { type ServerAddress, Sets } from "./site.ts";
import { WINDOW } from "./tick-query.ts";
import { CHECKOUT, fail, runTool, type ToolFailed } from "./tool.ts";

const TOOL = "idle-live";

/** `tick query` reports the last 100 ticks, 5 s, so windows of that length do not overlap. */
export const WINDOW_SECONDS = 5;

/** One `tick query` window, with the server's resident memory and CPU use over the time since the last one. */
export interface Sample {
	readonly avg: number;
	readonly p50: number;
	readonly p95: number;
	readonly p99: number;
	readonly ticks: number;
	readonly rss_mb: number;
	readonly cpu_pct: number;
}

export const parseTickQuery = (text: string) => {
	const found = WINDOW.exec(text);

	return found === null || found[5] === undefined
		? fail(TOOL, `unparseable /tick query: ${JSON.stringify(text)}`)
		: Effect.succeed({ avg: Number(found[1]), p50: Number(found[2]), p95: Number(found[3]), p99: Number(found[4]), ticks: Number(found[5]) });
};

export const summarize = (samples: ReadonlyArray<Sample>) => {
	const mean = (pick: (sample: Sample) => number): number => fmean(samples.map(pick));

	return {
		mspt_avg: mean((sample) => sample.avg),
		mspt_p50: mean((sample) => sample.p50),
		mspt_p95: mean((sample) => sample.p95),
		mspt_p99_worst: Math.max(...samples.map((sample) => sample.p99)),
		mspt_p99_mean: mean((sample) => sample.p99),
		rss_mb_max: Math.max(...samples.map((sample) => sample.rss_mb)),
		cpu_pct_mean: mean((sample) => sample.cpu_pct),
		windows: samples.length,
	};
};

const connectOnce = (address: ServerAddress) =>
	Effect.callback<void, ToolFailed>((resume) => {
		const socket = createConnection({ host: address.host, port: address.port, timeout: 5000 });

		socket.once("connect", () => {
			socket.destroy();
			resume(Effect.void);
		});
		socket.once("timeout", () => {
			socket.destroy();
			resume(Effect.fail(fail(TOOL, `${address.host}:${address.port}: connect timed out`)));
		});
		socket.once("error", (error) => resume(Effect.fail(fail(TOOL, `${address.host}:${address.port}: ${error.message}`))));

		return Effect.sync(() => socket.destroy());
	});

/** How long a TCP connect to the game port takes from here, `pings` times. */
export const tcpRtt = (address: ServerAddress, pings: number) =>
	Effect.gen(function* () {
		const times: Array<number> = [];

		for (let ping = 0; ping < pings; ping += 1) {
			const start = performance.now();

			yield* connectOnce(address);
			times.push(performance.now() - start);
			yield* Effect.sleep("200 millis");
		}

		return { median: median(times), max: Math.max(...times), n: pings };
	});

export interface Options {
	readonly durationSeconds: number;
	readonly tag: string;
	readonly address: ServerAddress;
	/** The directory the server's `server/run.pid` is in: its own, or the checkout's. */
	readonly serverDir: string;
	/** Whether the server is on another host, reached by ssh. */
	readonly remote: boolean;
	readonly windowSeconds?: number;
	readonly pings?: number;
}

/** MSPT, resident memory and CPU of the running server, in non-overlapping windows for the duration. It does not start or stop the server. */
export const measure = (options: Options) =>
	Effect.gen(function* () {
		const remote = yield* Remote;
		const rcon = yield* Rcon;
		const window = options.windowSeconds ?? WINDOW_SECONDS;
		const pid = Number((yield* remote.read("server", `${options.serverDir}/server/run.pid`).pipe(Effect.mapError((error) => fail(TOOL, error.message)))).trim());
		const rtt = yield* tcpRtt(options.address, options.pings ?? 30);
		const samples: Array<Sample> = [];

		yield* rcon.command("tick query");
		let before = (yield* processUse("server", pid)).cpuSeconds;
		let then = yield* Clock.currentTimeMillis;

		for (let done = 0; done < Math.floor(options.durationSeconds / window); done += 1) {
			yield* Effect.sleep(`${window * 1000} millis`);
			const tick = yield* parseTickQuery(yield* rcon.command("tick query"));
			const use = yield* processUse("server", pid);
			const now = yield* Clock.currentTimeMillis;

			samples.push({ ...tick, rss_mb: use.rssMb, cpu_pct: (100 * (use.cpuSeconds - before)) / ((now - then) / 1000) });
			before = use.cpuSeconds;
			then = now;
		}

		return {
			variant: "paper",
			scene: `idle-client-connected${options.tag}`,
			seed: 424242,
			mc: "1.21.11",
			server: options.remote ? "vm" : "local",
			tcp_rtt_ms: rtt,
			summary: summarize(samples),
			samples,
		};
	});

if (import.meta.main) {
	const command = Command.make(
		TOOL,
		{
			duration: Flag.Int("duration").pipe(Flag.withDefault(120), Flag.withDescription("seconds to sample")),
			tag: Flag.String("tag").pipe(Flag.withDefault(""), Flag.withDescription("appended to the scene's name")),
		},
		(flags) =>
			Effect.gen(function* () {
				const sets = yield* Sets;
				const set = yield* sets.selected;
				const target = yield* rconTarget(set, CHECKOUT);
				const fs = yield* FileSystem.FileSystem;

				const result = yield* measure({
					durationSeconds: flags.duration,
					tag: flags.tag,
					address: yield* sets.server(set.name),
					serverDir: set.serverDir ?? CHECKOUT,
					remote: set.serverSsh !== undefined,
				}).pipe(Effect.provide(Rcon.layer(target)), Effect.provide(Remote.layer(set)));

				const results = join(CHECKOUT, "bench", "results");
				const out = join(results, `${result.variant}-idle-${stamp(new Date())}.json`);

				yield* fs.makeDirectory(results, { recursive: true });
				yield* fs.writeFileString(out, JSON.stringify(result, null, 2));
				yield* Console.log(out);
				yield* Console.log(JSON.stringify(result.summary, null, 2));
			}).pipe(Effect.provide(Sets.layer(CHECKOUT, process.env))),
	);

	runTool(Command.run(command, { version: "0.0.0" }));
}
