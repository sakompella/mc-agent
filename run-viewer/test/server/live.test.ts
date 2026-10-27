import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, Fiber, Layer, Option, type Scope, Stream } from "effect";
import { FetchHttpClient } from "effect/http";
import { type GameSet, Sets } from "@lamo/tools/site";
import { type FakeBridge, fakeBridge } from "@lamo/tools/testing/fake-bridge";
import { fixtureSet } from "@lamo/tools/testing/fixture-set";
import { BOUNDARY, LiveFeed } from "../../src/server/live.ts";

const tokenFile = join(mkdtempSync(join(tmpdir(), "live-test-")), "bridge-token");

writeFileSync(tokenFile, "the-token\n");

const FRAMES = Array.from({ length: 200 }, (_, index) => [200, index + 1] as const);

const setsOf = (set: GameSet) =>
	Layer.succeed(
		Sets,
		Sets.of({
			selectedName: Effect.succeed(set.name),
			selected: Effect.succeed(set),
			named: () => Effect.succeed(set),
			settings: () => Effect.die("unused"),
			server: () => Effect.die("unused"),
			names: Effect.succeed([set.name]),
		}),
	);

/** `use` with a live feed over one set, `lamo`, whose bridge is `bridge`. */
const withFeed = <A>(bridge: FakeBridge, use: (feed: LiveFeed["Service"]) => Effect.Effect<A>) =>
	LiveFeed.use(use).pipe(
		Effect.provide(
			LiveFeed.layer.pipe(Layer.provide(setsOf(fixtureSet({ bridgeUrl: bridge.url, bridgeTokenFile: tokenFile }))), Layer.provide(FetchHttpClient.layer), Layer.provide(BunServices.layer)),
		),
	);

const frameRequests = (bridge: FakeBridge): number => bridge.requests.filter((request) => request.path.startsWith("/frame")).length;

const streamOf = (feed: LiveFeed["Service"], set: string) => feed.watch(set).pipe(Effect.map(Option.getOrThrow));

const text = (part: Uint8Array): string => new TextDecoder().decode(part);

const run = <A>(program: Effect.Effect<A, never, Scope.Scope>): Promise<A> => Effect.runPromise(Effect.scoped(program));

test("a watcher gets MJPEG parts of each new frame, asked for with the token, and a set the host lacks has no stream", async () => {
	await run(
		Effect.gen(function* () {
			const bridge = yield* fakeBridge(FRAMES);

			const [parts, missing] = yield* withFeed(bridge, (feed) =>
				Effect.all([streamOf(feed, "lamo").pipe(Effect.flatMap((frames) => Stream.runCollect(Stream.take(frames, 3)))), feed.watch("lamo_z")]),
			);

			const ids = parts.map((part) => Number(/jpeg of frame (\d+)/.exec(text(part))?.[1]));

			expect(text(parts[0] ?? new Uint8Array())).toMatch(new RegExp(`^--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: \\d+\r\n\r\njpeg of frame \\d+\r\n$`));
			expect(ids).toEqual(ids.toSorted((a, b) => a - b));
			expect(new Set(ids).size).toBe(3);
			expect(bridge.requests[0]).toEqual({ path: "/frame?format=jpeg&size=source&quality=70", authorization: "Bearer the-token" });
			expect(Option.isNone(missing)).toBe(true);
		}),
	);
});

test("the bridge is not asked before a page watches, and pages watching together share one request at a time", async () => {
	await run(
		Effect.gen(function* () {
			const bridge = yield* fakeBridge(FRAMES, true);

			yield* withFeed(bridge, (feed) =>
				Effect.gen(function* () {
					yield* Effect.sleep("150 millis");
					expect(frameRequests(bridge)).toBe(0);
					const watchers = yield* Effect.forEach([1, 2, 3], () => streamOf(feed, "lamo").pipe(Effect.flatMap(Stream.runDrain), Effect.forkChild));
					yield* Effect.sleep("300 millis");
					expect(frameRequests(bridge)).toBe(1);
					yield* Fiber.interruptAll(watchers);
				}),
			);
		}),
	);
});

test("the bridge is no longer asked once the last page stops watching, and a new page starts it again", async () => {
	await run(
		Effect.gen(function* () {
			const bridge = yield* fakeBridge(FRAMES);

			yield* withFeed(bridge, (feed) =>
				Effect.gen(function* () {
					const first = yield* streamOf(feed, "lamo").pipe(Effect.flatMap(Stream.runDrain), Effect.forkChild);
					yield* streamOf(feed, "lamo").pipe(Effect.flatMap((frames) => Stream.runDrain(Stream.take(frames, 2))));
					const whileOneWatches = frameRequests(bridge);
					yield* Effect.sleep("200 millis");
					expect(frameRequests(bridge)).toBeGreaterThan(whileOneWatches);
					yield* Fiber.interrupt(first);
					yield* Effect.sleep("100 millis");
					const stopped = frameRequests(bridge);
					yield* Effect.sleep("300 millis");
					expect(frameRequests(bridge)).toBe(stopped);
					yield* streamOf(feed, "lamo").pipe(Effect.flatMap((frames) => Stream.runDrain(Stream.take(frames, 1))));
					expect(frameRequests(bridge)).toBeGreaterThan(stopped);
				}),
			);
		}),
	);
});
