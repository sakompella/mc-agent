import { basename, join } from "node:path";
import { arenaLock } from "@lamo/liveeval/arena-lock";
import type { Contestant } from "@lamo/liveeval/contestant";
import { GameConnection, overNewConnection } from "@lamo/liveeval/game";
import { programmingAgent } from "@lamo/liveeval/programming-agent";
import { specOf } from "@lamo/liveeval/run-spec";
import { fmean, fsum, round } from "@lamo/core/python-numbers";
import { arenaStage } from "@lamo/liveeval/arena-stage";
import { attemptAll, PartialCleanup } from "@lamo/liveeval/cleanup-steps";
import type { Site } from "@lamo/liveeval/stage";
import { drawScene } from "@lamo/liveeval/scene-draw";
import { LOG } from "@lamo/liveeval/tasks";
import { startRun, stopRun } from "@lamo/liveeval/telemetry";
import { placesOf } from "@lamo/liveeval/world-backup";
import { Clock, Console, Effect, FileSystem, Layer } from "effect";
import { Argument, Command } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { Bridge } from "./bridge.ts";
import { stamp } from "./local-time.ts";
import { Rcon, rconTarget } from "./rcon.ts";
import { Remote } from "./remote.ts";
import { Sets } from "./site.ts";
import { WINDOW } from "./tick-query.ts";
import { CHECKOUT, fail, runTool } from "./tool.ts";

const TOOL = "plugin-overhead";

/** `tick query` reports the last 100 ticks, 5 s, so windows of that length do not overlap. */
export const WINDOW_SECONDS = 5;

/** The recording goes on and off every this many windows, so warm-up and drift hit both states alike. */
export const BLOCK_WINDOWS = 2;

const WALK = "walk around in wide circles and never stop";

export interface Row {
	readonly state: "on" | "off";
	readonly mean: number;
	readonly p50: number;
	readonly p95: number;
	readonly p99: number;
}

/** Windows of `tick query`, the recording of the telemetry plugin on for one block and off for the next, starting on, until `seconds` have passed or `ended`. */
export const windows = (seconds: number, ended: Effect.Effect<boolean>, windowSeconds: number = WINDOW_SECONDS) =>
	Effect.suspend(() => {
		let recording = false;

		const sample = Effect.gen(function* () {
			const rcon = yield* Rcon;
			const rows: Array<Row> = [];
			const started = yield* Clock.currentTimeMillis;
			const end = started + seconds * 1000;

			for (let index = 0; (yield* Clock.currentTimeMillis) < end && !(yield* ended); index += 1) {
				if (index % BLOCK_WINDOWS === 0) {
					yield* recording ? stopRun : startRun(`ab-${Math.floor(started / 1000)}-${index}`);
					recording = !recording;
				}

				yield* Effect.sleep(`${windowSeconds * 1000} millis`);
				const found = WINDOW.exec(yield* rcon.command("tick query"));

				if (found !== null) rows.push({ state: recording ? "on" : "off", mean: Number(found[1]), p50: Number(found[2]), p95: Number(found[3]), p99: Number(found[4]) });
			}

			if (recording) yield* stopRun;

			return rows;
		});

		return sample.pipe(Effect.onError(() => (recording ? Effect.ignore(stopRun) : Effect.void)));
	});

const stdev = (values: ReadonlyArray<number>): number => {
	const mean = fmean(values);

	return Math.sqrt(fsum(values.map((value) => (value - mean) ** 2)) / (values.length - 1));
};

/** Mean tick time and tail per state, and the paired difference of on and off blocks, which is what the plugin costs, with its standard error. */
export const summarize = (rows: ReadonlyArray<Row>) => {
	const of = (state: Row["state"]) => rows.filter((row) => row.state === state);

	const stats = (state: Row["state"]) => ({
		windows: of(state).length,
		mean_ms: round(fmean(of(state).map((row) => row.mean)), 3),
		p95_ms: round(fmean(of(state).map((row) => row.p95)), 3),
		p99_ms: round(fmean(of(state).map((row) => row.p99)), 3),
	});

	const blocks = Array.from({ length: Math.floor(rows.length / BLOCK_WINDOWS) }, (_, block) => rows.slice(block * BLOCK_WINDOWS, (block + 1) * BLOCK_WINDOWS));
	const blockMeans = (state: Row["state"]) => blocks.filter((block) => block[0]?.state === state).map((block) => fmean(block.map((row) => row.mean)));
	const [on, off] = [blockMeans("on"), blockMeans("off")];
	const pairs = Math.min(on.length, off.length);
	const differences = on.slice(0, pairs).map((value, at) => value - (off[at] ?? 0));

	return { on: stats("on"), off: stats("off"), on_minus_off_mean_ms: round(fmean(differences), 3), stderr_ms: pairs > 1 ? round(stdev(differences) / Math.sqrt(pairs), 3) : null };
};

/** The programming agent walks the player round the early-game scene for the whole time, in the arena the evaluator builds and puts back. */
export const moving = (seconds: number, site: Site, contestant: Contestant) =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const runDir = `${site.runsDir}/${yield* site.stamp}-plugin-overhead`;
			const stage = yield* arenaStage(site, yield* drawScene("early_game", 0), { name: "walk", objective: WALK, goal: LOG, seconds }, contestant, { seconds, runId: basename(runDir) });

			yield* fs.makeDirectory(runDir, { recursive: true });

			const play = Effect.gen(function* () {
				yield* stage.setUp();
				yield* stage.build([contestant.player]);
				yield* Effect.sleep(stage.settle);
				yield* contestant.client;
				yield* contestant.start(WALK, seconds, runDir);

				return yield* windows(seconds, contestant.ended);
			});

			const putBack = Effect.gen(function* () {
				yield* contestant.stop;
				const failures = yield* overNewConnection(attemptAll(stage.putBack(contestant.player)));

				if (failures.length > 0) return yield* new PartialCleanup({ failures });
			});

			return yield* play.pipe(Effect.ensuring(Effect.orDie(putBack)));
		}),
	);

if (import.meta.main) {
	const command = Command.make(
		TOOL,
		{
			mode: Argument.Literals("mode", ["idle", "moving"]).pipe(Argument.withDescription("idle: lamo stands at the spawn; moving: the programming agent walks lamo around")),
			seconds: Argument.Finite("seconds").pipe(Argument.withDefault(360)),
		},
		(args) =>
			Effect.scoped(
				Effect.gen(function* () {
					const sets = yield* Sets;
					const set = yield* sets.selected;
					const target = yield* rconTarget(set, CHECKOUT);
					const places = placesOf(CHECKOUT, set);
					const connection = Layer.succeed(GameConnection, GameConnection.of({ rcon: Rcon.layer(target) }));

					const site: Site = {
						root: CHECKOUT,
						set,
						places,
						runsDir: join(CHECKOUT, "logs", "runs"),
						stamp: Effect.map(Clock.currentTimeMillis, (ms) => (set.isDefault ? stamp(new Date(ms)) : `${stamp(new Date(ms))}-${set.name}`)),
					};

					yield* arenaLock(places.arenaLock);

					const rows = yield* GameConnection.use(({ rcon }) =>
						Effect.gen(function* () {
							if (args.mode === "idle") return yield* windows(args.seconds, Effect.succeed(false));
							const spec = yield* Effect.fromResult(specOf({ set: set.name, play: { kind: "free", objective: WALK } }, TOOL));
							const contestant = yield* programmingAgent({ root: CHECKOUT, set, server: yield* sets.server(set.name), spec });

							return yield* moving(args.seconds, site, contestant);
						}).pipe(Effect.provide(rcon)),
					).pipe(Effect.provide(connection), Effect.provide(Bridge.layer(set).pipe(Layer.provide(FetchHttpClient.layer))), Effect.provide(Remote.layer(set)));

					if (rows.length === 0 || !rows.some((row) => row.state === "on") || !rows.some((row) => row.state === "off")) return yield* fail(TOOL, "no window of each state was sampled; run longer");
					yield* Console.log(JSON.stringify({ mode: args.mode, ...summarize(rows) }));
				}).pipe(Effect.provide(Sets.layer(CHECKOUT, process.env))),
			),
	);

	runTool(Command.run(command, { version: "0.0.0" }));
}
