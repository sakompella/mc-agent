import { Clock, Context, Duration, Effect, FileSystem, Layer, Option, Stream, SubscriptionRef, Fiber } from "effect";
import type { HttpClient } from "effect/http";
import { Bridge, type Frame } from "@lamo/tools/bridge";
import { type GameSet, Sets } from "@lamo/tools/site";

/**
 * A set's client screen, live, for the user's page (README.md, "Live"). Never recorded, never shown to the agent.
 * One poller per set asks the set's bridge for its newest frame while at least one page watches, and every watcher gets each new frame. So the stream holds at most one of the bridge's two encoder slots and the agent's observe keeps the other.
 * It asks again one capture period after its last request, so it rarely encodes a frame twice.
 */

const QUALITY = 70;

/** The clients' maxFps. */
const MIN_GAP_MS = 1000 / 30;

/** After the bridge gave the frame it already gave; doubles while it keeps doing so. */
const REPEAT_GAP_MS = 5;

/** After a 429, a 503 or a bridge that did not answer. */
const FAILED_GAP_MS = 250;

export const BOUNDARY = "frame";

interface Feed {
	readonly latest: SubscriptionRef.SubscriptionRef<Option.Option<Frame>>;
	watchers: number;
	poller: Option.Option<Fiber.Fiber<never>>;
}

const part = (jpeg: Uint8Array): Uint8Array => Buffer.concat([Buffer.from(`--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`), jpeg, Buffer.from("\r\n")]);

export class LiveFeed extends Context.Service<
	LiveFeed,
	{
		/** The set's screen as MJPEG parts, from the newest frame on, while the stream is read; none for a set this host does not have. */
		watch(set: string): Effect.Effect<Option.Option<Stream.Stream<Uint8Array>>>;
	}
>()("run-viewer/LiveFeed") {
	static readonly layer: Layer.Layer<LiveFeed, never, Sets | FileSystem.FileSystem | HttpClient.HttpClient> = Layer.effect(
		LiveFeed,
		Effect.gen(function* () {
			const sets = yield* Sets;
			const services = yield* Effect.context<FileSystem.FileSystem | HttpClient.HttpClient>();
			const feeds = new Map<string, Feed>();

			const poll = (set: GameSet, latest: Feed["latest"]) =>
				Effect.gen(function* () {
					let periodMs = 0;
					let repeats = 0;

					for (;;) {
						const last = yield* SubscriptionRef.get(latest);
						const sent = yield* Clock.currentTimeMillis;
						const answered = yield* Bridge.use((bridge) => bridge.frame({ format: "jpeg", size: "source", quality: QUALITY })).pipe(Effect.provide(Bridge.layer(set)), Effect.option);

						if (Option.isNone(answered)) {
							yield* Effect.sleep(Duration.millis(FAILED_GAP_MS));
							continue;
						}

						const frame = answered.value;

						if (Option.isSome(last) && frame.frameId === last.value.frameId) {
							repeats += 1;
							yield* Effect.sleep(Duration.millis(Math.min(REPEAT_GAP_MS * 2 ** (repeats - 1), FAILED_GAP_MS)));
							continue;
						}

						if (Option.isSome(last)) periodMs = (frame.capturedAtMs - last.value.capturedAtMs) / (frame.frameId - last.value.frameId);

						repeats = 0;
						yield* SubscriptionRef.set(latest, Option.some(frame));
						const now = yield* Clock.currentTimeMillis;
						yield* Effect.sleep(Duration.millis(Math.max(0, sent + Math.max(MIN_GAP_MS, periodMs) - now)));
					}
				}).pipe(Effect.provideContext(services));

			const feedOf = (set: GameSet) =>
				Effect.gen(function* () {
					const known = feeds.get(set.name);

					if (known !== undefined) return known;
					const feed: Feed = { latest: yield* SubscriptionRef.make(Option.none<Frame>()), watchers: 0, poller: Option.none() };
					feeds.set(set.name, feed);

					return feed;
				});

			const join = (set: GameSet, feed: Feed) =>
				Effect.gen(function* () {
					feed.watchers += 1;

					if (Option.isNone(feed.poller)) feed.poller = Option.some(yield* Effect.forkDetach(poll(set, feed.latest)));
				});

			const leave = (feed: Feed) =>
				Effect.gen(function* () {
					feed.watchers -= 1;

					if (feed.watchers > 0 || Option.isNone(feed.poller)) return;
					const poller = feed.poller.value;
					feed.poller = Option.none();
					yield* Fiber.interrupt(poller);
					yield* SubscriptionRef.set(feed.latest, Option.none());
				});

			const watch = (name: string) =>
				Effect.gen(function* () {
					const names = yield* sets.names;

					if (!names.includes(name)) return Option.none();
					const set = yield* sets.named(name).pipe(Effect.option);

					if (Option.isNone(set)) return Option.none();
					const feed = yield* feedOf(set.value);

					const frames = Stream.unwrap(
						Effect.acquireRelease(join(set.value, feed), () => leave(feed)).pipe(
							Effect.as(
								SubscriptionRef.changes(feed.latest).pipe(
									Stream.filter(Option.isSome),
									Stream.changesWith((a, b) => a.value.frameId === b.value.frameId),
									Stream.map((frame) => part(frame.value.bytes)),
								),
							),
						),
					);

					return Option.some(frames);
				});

			return LiveFeed.of({ watch });
		}),
	);
}
