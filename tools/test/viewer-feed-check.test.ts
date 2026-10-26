import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, type Scope } from "effect";
import { FetchHttpClient } from "effect/http";
import { Bridge } from "../src/bridge.ts";
import { Message } from "../src/feed.ts";
import { fakeMod } from "../src/testing/fake-control.ts";
import { encodeFrame } from "../src/testing/feed-encoder.ts";
import { fixtureSet } from "../src/testing/fixture-set.ts";
import { feedCheck } from "../src/viewer-feed-check.ts";

const tokenFile = join(mkdtempSync(join(tmpdir(), "feed-check-")), "token");

await Bun.write(tokenFile, "token\n");

const frames = [Message.Hello(), Message.Palette({ entries: 1 }), Message.Section({ key: [0, 0, 0] }), Message.Pose(), Message.Entities({ count: 2 }), Message.SnapshotDone({ sections: 1 })].map(encodeFrame);

const run = <A, E>(use: (feedPort: number) => Effect.Effect<A, E, Bridge | Scope.Scope | import("effect/http").HttpClient.HttpClient>) =>
	Effect.gen(function* () {
		const mod = yield* fakeMod();

		const feed = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch(request) {
				if (request.headers.get("authorization") !== "Bearer feed-token") return new Response("no", { status: 401 });

				if (new URL(request.url).pathname === "/feed-stats") return Response.json({ tick_mean_ms: 0.4, queue_depth: 0 });

				return new Response(new ReadableStream({ start: (controller) => void frames.forEach((frame) => controller.enqueue(frame)) }));
			},
		});

		yield* Effect.addFinalizer(() => Effect.promise(() => feed.stop(true)));
		mod.statsAre({ frames: 10, mean_fps: 60 });

		return yield* use(feed.port ?? 0).pipe(Effect.provide(Bridge.layer(fixtureSet({ bridgeUrl: mod.url, bridgeTokenFile: tokenFile }))));
	}).pipe(Effect.provide(FetchHttpClient.layer), Effect.provide(BunServices.layer), Effect.scoped, Effect.runPromise);

test("a viewer reads the snapshot and the live messages, and the frame rate is measured with and without it", async () => {
	const summary = await run((feedPort) => feedCheck({ feedPort, feedToken: "feed-token", seconds: 0.1, expectOff: false }));

	expect(summary).toMatchObject({
		frame_rate_without_viewer: { mean_fps: 60 },
		frame_rate_with_viewer: { mean_fps: 60 },
		feed_stats: { tick_mean_ms: 0.4 },
		viewer: { error: null, snapshot_sections: 1, last_entity_count: 2, saw_pose: true, messages_by_type: { 1: 1, 3: 1, 9: 1 } },
	});
});

test("with the feed expected off, a closed port is reported as not listening", async () => {
	const summary = await run(() => feedCheck({ feedPort: 1, feedToken: "", seconds: 0.1, expectOff: true }));

	expect(summary).toMatchObject({ feed_listening: false, frame_rate: { mean_fps: 60 } });
});
