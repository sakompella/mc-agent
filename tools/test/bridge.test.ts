import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Duration, Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { Bridge, BridgeUnavailable, type FrameQuery } from "../src/bridge.ts";
import { FAKE_HEALTH, type FakeBridge, type FakeFrameAnswer, fakeBridge } from "../src/testing/fake-bridge.ts";
import { fixtureSet } from "../src/testing/fixture-set.ts";

const tokenFile = join(mkdtempSync(join(tmpdir(), "bridge-test-")), "bridge-token");

await Bun.write(tokenFile, "the-token\n");

const SOURCE: FrameQuery = { format: "jpeg", size: "source", quality: 70 };

const against = <A, E>(bridge: FakeBridge, program: Effect.Effect<A, E, Bridge>, timeout?: Duration.Input): Promise<A> =>
	program.pipe(
		Effect.provide(Bridge.layer(fixtureSet({ bridgeUrl: bridge.url, bridgeTokenFile: tokenFile }), timeout)),
		Effect.provide(FetchHttpClient.layer),
		Effect.provide(BunServices.layer),
		Effect.scoped,
		Effect.runPromise,
	);

const withFake = <A>(answers: ReadonlyArray<FakeFrameAnswer>, use: (bridge: FakeBridge) => Promise<A>, stall: boolean | "body" = false, tickAgeMs?: number): Promise<A> =>
	Effect.gen(function* () {
		const bridge = yield* fakeBridge(answers, stall, tickAgeMs);

		return yield* Effect.promise(() => use(bridge));
	}).pipe(Effect.scoped, Effect.runPromise);

test("a frame comes with the ids and times the mod put in its headers, asked for with the token", async () => {
	await withFake([[200, 42]], async (bridge) => {
		const frame = await against(
			bridge,
			Effect.flatMap(Bridge, (client) => client.frame(SOURCE)),
		);

		expect(new TextDecoder().decode(frame.bytes)).toBe("jpeg of frame 42");
		expect(frame).toMatchObject({ frameId: 42, screenId: 4, capturedAtMs: 1_700_000_001_386, encodeMs: 7.5 });
		expect(bridge.requests).toEqual([{ path: "/frame?format=jpeg&size=source&quality=70", authorization: "Bearer the-token" }]);
	});
});

test("an explicit size is asked for as width and height", async () => {
	await withFake([[200, 1]], async (bridge) => {
		await against(
			bridge,
			Effect.flatMap(Bridge, (client) => client.frame({ format: "png", size: { width: 640, height: 360 } })),
		);

		expect(bridge.requests.map((request) => request.path)).toEqual(["/frame?format=png&width=640&height=360"]);
	});
});

test("both encoder slots busy is BridgeBusy, and any other refusal is BridgeUnavailable with its status", async () => {
	await withFake(
		[
			[429, 0],
			[503, 0],
		],
		async (bridge) => {
			const failures = await against(
				bridge,
				Effect.gen(function* () {
					const client = yield* Bridge;

					return [yield* Effect.flip(client.frame(SOURCE)), yield* Effect.flip(client.frame(SOURCE))];
				}),
			);

			expect(failures.map((failure) => failure._tag)).toEqual(["BridgeBusy", "BridgeUnavailable"]);
			expect(failures[1]).toMatchObject({ reason: "HTTP 503" });
		},
	);
});

test("health is the client's own account of itself", async () => {
	await withFake([], async (bridge) => {
		const health = await against(
			bridge,
			Effect.flatMap(Bridge, (client) => client.health),
		);

		expect(health).toEqual(FAKE_HEALTH);
	});
});

test("a client whose tick is stale answers health with 503 and ok false, and the tick age still reads", async () => {
	await withFake(
		[],
		async (bridge) => {
			const health = await against(
				bridge,
				Effect.flatMap(Bridge, (client) => client.health),
			);

			expect(health).toEqual({ ...FAKE_HEALTH, ok: false, tick_age_ms: 42_000 });
		},
		false,
		42_000,
	);
});

test("a bridge that stops answering is BridgeUnavailable after the timeout", async () => {
	await withFake(
		[],
		async (bridge) => {
			const failure = await against(
				bridge,
				Effect.flatMap(Bridge, (client) => Effect.flip(client.health)),
				Duration.millis(60),
			);

			expect(failure).toBeInstanceOf(BridgeUnavailable);
			expect(failure).toMatchObject({ reason: "timed out" });
		},
		true,
	);
});

test("a body that stops after its headers is BridgeUnavailable after the timeout, for health and for a frame", async () => {
	await withFake(
		[],
		async (bridge) => {
			const failures = await against(
				bridge,
				Effect.gen(function* () {
					const client = yield* Bridge;

					return [yield* Effect.flip(client.health), yield* Effect.flip(client.frame(SOURCE))];
				}),
				Duration.millis(80),
			);

			for (const failure of failures) expect(failure).toMatchObject({ reason: "timed out" });
		},
		"body",
	);
});

test("a token file that cannot be read is BridgeUnavailable when the layer is built", async () => {
	const failure = await Effect.gen(function* () {
		const bridge = yield* fakeBridge([]);

		return yield* Effect.flip(Effect.scoped(Effect.provide(Effect.service(Bridge), Bridge.layer(fixtureSet({ bridgeUrl: bridge.url, bridgeTokenFile: "/nonexistent/token" })))));
	}).pipe(Effect.provide(FetchHttpClient.layer), Effect.provide(BunServices.layer), Effect.scoped, Effect.runPromise);

	expect(failure._tag).toBe("BridgeUnavailable");
});
