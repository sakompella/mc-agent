import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { Clock, Console, Duration, Effect, FileSystem, Layer, Option, Ref, Schema, Stream } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import net from "node:net";
import { Bridge } from "./bridge.ts";
import { decodeFrame, EMPTY, type FeedState, splitFrames, take } from "./feed.ts";
import { Rcon, rconTarget } from "./rcon.ts";
import { GameSet, Sets } from "./site.ts";
import { CHECKOUT, fail, runTool } from "./tool.ts";

const TOOL = "viewer-feed-check";

const SNAPSHOT_WAIT = Duration.seconds(60);

/** The bridge's frame statistics the summary keeps. */
const FrameStats = Schema.Struct({
	frames: Schema.optional(Schema.Number),
	mean_fps: Schema.optional(Schema.Number),
	frame_time_p50_ms: Schema.optional(Schema.Number),
	frame_time_p99_ms: Schema.optional(Schema.Number),
	one_percent_low_fps: Schema.optional(Schema.Number),
});

const Reset = Schema.Struct({});

/** The feed's own counters (`GET /feed-stats`): numbers and texts by name. */
const FeedStats = Schema.Record(Schema.String, Schema.Union([Schema.Number, Schema.String, Schema.Boolean, Schema.Null]));

export interface FeedCheckOptions {
	readonly feedPort: number;
	readonly feedToken: string;
	readonly seconds: number;
	readonly expectOff: boolean;
	/** Sets a block over RCON, for the check of block changes. */
	readonly rcon?: (command: string) => Effect.Effect<string, Error>;
	readonly blockChange?: readonly [number, number, number];
}

const frameRate = (bridge: Bridge["Service"], seconds: number) =>
	Effect.gen(function* () {
		yield* bridge.call("/stats/reset", Reset, {});
		yield* Effect.sleep(Duration.seconds(seconds));

		const stats = yield* bridge.call("/stats", FrameStats);

		return {
			frames: stats.frames ?? null,
			mean_fps: stats.mean_fps ?? null,
			frame_time_p50_ms: stats.frame_time_p50_ms ?? null,
			frame_time_p99_ms: stats.frame_time_p99_ms ?? null,
			one_percent_low_fps: stats.one_percent_low_fps ?? null,
		};
	});

const listening = (port: number): Effect.Effect<boolean> =>
	Effect.callback<boolean>((resume) => {
		const socket = net.createConnection({ host: "127.0.0.1", port, timeout: 2000 });

		const answer = (up: boolean) => (): void => {
			socket.destroy();
			resume(Effect.succeed(up));
		};

		socket.once("connect", answer(true));
		socket.once("error", answer(false));
		socket.once("timeout", answer(false));

		return Effect.sync(() => socket.destroy());
	});

/** Places then removes a block over RCON and reports which feed messages for its section followed each change. */
const blockChange = (rcon: (command: string) => Effect.Effect<string, Error>, state: Ref.Ref<FeedState>, at: readonly [number, number, number]) =>
	Effect.gen(function* () {
		const [x, y, z] = at;
		const section: readonly [number, number, number] = [x >> 4, y >> 4, z >> 4];
		const steps: Array<{ readonly block: string; readonly rcon: string; readonly feed_messages_after: ReadonlyArray<readonly [string, number]> }> = [];

		for (const block of ["minecraft:stone", "minecraft:air"]) {
			const sent = yield* Clock.currentTimeMillis;
			const reply = (yield* rcon(`setblock ${x} ${y} ${z} ${block}`)).trim();

			yield* Effect.sleep(Duration.seconds(2));

			const seen = (yield* Ref.get(state)).sections.get(section.join(",")) ?? [];

			steps.push({ block, rcon: reply, feed_messages_after: seen.flatMap(([kind, when]) => (when >= sent ? [[kind, Math.round(when - sent) / 1000] as const] : [])) });
		}

		return { section, steps };
	});

/** Measures the bridge's frame rate with no viewer and with the feed's viewer connected, reading the snapshot and the live stream as a viewer does. Or, with `expectOff`, only that nothing listens on the feed port. */
export const feedCheck = (options: FeedCheckOptions) =>
	Effect.gen(function* () {
		const bridge = yield* Bridge;

		if (options.expectOff) return { feed_listening: yield* listening(options.feedPort), frame_rate: yield* frameRate(bridge, options.seconds) };

		const client = yield* HttpClient.HttpClient;
		const feed = `http://127.0.0.1:${options.feedPort}`;
		const authorized = (path: string) => HttpClientRequest.bearerToken(HttpClientRequest.get(`${feed}${path}`), options.feedToken);
		const without = yield* frameRate(bridge, options.seconds);
		const started = yield* Clock.currentTimeMillis;
		const response = yield* client.execute(authorized("/observe")).pipe(Effect.mapError((error) => fail(TOOL, error.message)));

		if (response.status !== 200) return yield* fail(TOOL, `the feed answered HTTP ${response.status}`);

		const state = yield* Ref.make(EMPTY);
		const failed = yield* Ref.make<string | undefined>(undefined);
		let pending: Buffer = Buffer.alloc(0);

		yield* response.stream.pipe(
			Stream.runForEach((chunk) =>
				Effect.gen(function* () {
					const arrived = splitFrames(Buffer.concat([pending, Buffer.from(chunk)]));

					pending = arrived.rest;

					for (const frame of arrived.frames) {
						const message = yield* decodeFrame(frame);

						yield* Ref.update(state, (seen) => take(seen, message, frame.length + 4, Date.now()));
					}
				}),
			),
			Effect.catchTag("FeedInvalid", (error) => Ref.set(failed, error.message)),
			Effect.ignore,
			Effect.forkScoped,
		);

		const deadline = started + Duration.toMillis(SNAPSHOT_WAIT);

		while ((yield* Ref.get(state)).snapshotSections === undefined && (yield* Ref.get(failed)) === undefined && (yield* Clock.currentTimeMillis) < deadline) yield* Effect.sleep(Duration.millis(200));

		const withViewer = yield* frameRate(bridge, options.seconds);
		const feedStats = yield* client.execute(authorized("/feed-stats")).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(FeedStats)), Effect.mapError((error) => fail(TOOL, error.message)));
		const changes = options.rcon !== undefined && options.blockChange !== undefined ? yield* blockChange(options.rcon, state, options.blockChange).pipe(Effect.mapError((error) => fail(TOOL, error.message))) : null;
		const seen = yield* Ref.get(state);

		return {
			frame_rate_without_viewer: without,
			frame_rate_with_viewer: withViewer,
			feed_stats: feedStats,
			block_change: changes,
			viewer: {
				error: (yield* Ref.get(failed)) ?? null,
				snapshot_sections: seen.snapshotSections ?? null,
				snapshot_seconds: seen.snapshotAtMs === undefined ? null : (seen.snapshotAtMs - started) / 1000,
				messages_by_type: Object.fromEntries(seen.counts),
				bytes: seen.bytes,
				last_entity_count: seen.entities,
				saw_pose: seen.sawPose,
			},
		};
	}).pipe(Effect.scoped);

export interface Flags {
	readonly out: string;
	readonly feedPort: number;
	readonly tokenFile: string;
	readonly bridgePort: Option.Option<number>;
	readonly bridgeTokenFile: Option.Option<string>;
	readonly seconds: number;
	readonly expectOff: boolean;
	readonly blockChange: Option.Option<string>;
}

/** `--block-change X Y Z`, three integers as the Python tool takes them, as the one value `X,Y,Z` the flag parser reads. */
export const joinBlockChange = (argv: ReadonlyArray<string>): ReadonlyArray<string> => {
	const at = argv.indexOf("--block-change");

	return at < 0 || argv.length < at + 4 ? argv : [...argv.slice(0, at), "--block-change", argv.slice(at + 1, at + 4).join(","), ...argv.slice(at + 4)];
};

/** The three integers of `X,Y,Z`, or nothing when it is anything else. */
export const parseBlock = (text: string): readonly [number, number, number] | undefined => {
	const parts = text.split(",");
	const [x, y, z] = parts.map((part) => (/^-?\d+$/.test(part) ? Number(part) : Number.NaN));

	return parts.length === 3 && Number.isInteger(x) && Number.isInteger(y) && Number.isInteger(z) ? [x ?? 0, y ?? 0, z ?? 0] : undefined;
};

export const viewerFeedCheck = <E extends { readonly _tag: string }, R>(act: (flags: Flags) => Effect.Effect<void, E, R>) =>
	Command.make(
		"viewer-feed-check",
		{
			out: Argument.String("out"),
			feedPort: Flag.Int("feed-port").pipe(Flag.withDefault(8769)),
			tokenFile: Flag.String("token-file").pipe(Flag.withDefault(join(homedir(), ".local/state/lamo/viewer-feed-token"))),
			bridgePort: Flag.Int("bridge-port").pipe(Flag.optional),
			bridgeTokenFile: Flag.String("bridge-token-file").pipe(Flag.optional),
			seconds: Flag.Finite("seconds").pipe(Flag.withDefault(30)),
			expectOff: Flag.Boolean("expect-off").pipe(Flag.withDefault(false)),
			blockChange: Flag.String("block-change").pipe(Flag.optional, Flag.withDescription("X Y Z: after the measurements, set and clear this block with RCON")),
		},
		act,
	);

const measure = (flags: Flags) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const set = yield* (yield* Sets).selected;
		const target = new GameSet({ ...set, bridgeUrl: Option.match(flags.bridgePort, { onNone: () => set.bridgeUrl, onSome: (port) => `http://127.0.0.1:${port}` }), bridgeTokenFile: Option.getOrElse(flags.bridgeTokenFile, () => set.bridgeTokenFile) });
		const at = Option.map(flags.blockChange, (text) => parseBlock(text));

		if (Option.isSome(at) && at.value === undefined) return yield* fail(TOOL, "--block-change takes three integers: X Y Z");

		const block = Option.getOrUndefined(at);
		const feedToken = flags.expectOff ? "" : (yield* fs.readFileString(flags.tokenFile).pipe(Effect.orDie)).trim();

		const check = (rcon?: (command: string) => Effect.Effect<string, Error>) =>
			feedCheck({ feedPort: flags.feedPort, feedToken, seconds: flags.seconds, expectOff: flags.expectOff, rcon, blockChange: block }).pipe(Effect.provide(Bridge.layer(target)));

		const summary =
			block === undefined
				? yield* check()
				: yield* Effect.flatMap(Rcon, (rcon) => check((text) => rcon.command(text))).pipe(Effect.provide(Layer.unwrap(Effect.map(rconTarget(set, CHECKOUT), (found) => Rcon.layer(found)))));

		const text = JSON.stringify(summary, null, 2);

		yield* fs.makeDirectory(resolve(flags.out), { recursive: true });
		yield* fs.writeFileString(join(resolve(flags.out), "summary.json"), text);
		yield* Console.log(text);
	}).pipe(Effect.provide(Sets.layer(CHECKOUT, process.env)), Effect.provide(FetchHttpClient.layer));

if (import.meta.main) runTool(Command.runWith(viewerFeedCheck(measure), { version: "0.0.0" })(joinBlockChange(process.argv.slice(2))));
