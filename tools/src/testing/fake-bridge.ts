import { Effect, Scope } from "effect";

export const FAKE_HEALTH = {
	ok: true,
	minecraft_version: "1.21.11",
	mod_version: "0.1.0",
	mod_sha256: "cd34",
	renderer: "OpenGL / test",
	window_width: 1280,
	window_height: 720,
	fov: 90,
	gamma: 1,
};

/** The tick age past which the mod answers `/health` with 503 and `ok: false`. */
export const STALE_TICK_MS = 2000;

/** `GET /health` as the mod answers it for a client whose latest tick is `tickAgeMs` old, or that has not ticked yet. */
export const healthResponse = (tickAgeMs: number | undefined): Response =>
	tickAgeMs === undefined
		? Response.json(FAKE_HEALTH)
		: tickAgeMs > STALE_TICK_MS
			? Response.json({ ...FAKE_HEALTH, ok: false, tick_age_ms: tickAgeMs }, { status: 503 })
			: Response.json({ ...FAKE_HEALTH, tick_age_ms: tickAgeMs });

export interface FakeBridgeRequest {
	readonly path: string;
	readonly authorization: string | null;
}

export interface FakeBridge {
	readonly url: string;
	readonly requests: ReadonlyArray<FakeBridgeRequest>;
}

/** Whether a frame request is answered with a status and, on 200, the frame the bridge says it has. */
export type FakeFrameAnswer = readonly [status: number, frame: number];

/**
 * The bridge's `/health` and `/frame` as the evaluator meets them. Frame answers come from `answers`, one per frame request and the last
 * repeated once they run out. With `tickAgeMs`, `/health` carries it and answers as the mod does. A 200 carries `jpeg of frame N` and the headers the mod sends; `stall` makes every request hang, or, as "body", answers 200 with the start of a body that never ends.
 */
export const fakeBridge = (answers: ReadonlyArray<FakeFrameAnswer>, stall: boolean | "body" = false, tickAgeMs: number | undefined = undefined): Effect.Effect<FakeBridge, never, Scope.Scope> =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const requests: Array<FakeBridgeRequest> = [];
			let polls = 0;

			const server = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				async fetch(request) {
					const url = new URL(request.url);

					requests.push({ path: url.pathname + url.search, authorization: request.headers.get("Authorization") });

					if (stall === "body") {
						return new Response(new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode("{")) }), {
							headers: { "X-Frame-Id": "1", "X-Screen-Id": "0", "X-Captured-At-Ms": "1", "X-Age-Ms": "0", "X-Encode-Ms": "1" },
						});
					}

					if (stall) await new Promise(() => undefined);

					if (url.pathname === "/health") return healthResponse(tickAgeMs);

					const [status, frame] = answers[Math.min(polls++, answers.length - 1)] ?? [503, 0];

					if (status !== 200) return new Response("", { status });

					return new Response(`jpeg of frame ${frame}`, {
						headers: {
							"Content-Type": "image/jpeg",
							"X-Frame-Id": String(frame),
							"X-Screen-Id": String(Math.floor(frame / 10)),
							"X-Captured-At-Ms": String(1_700_000_000_000 + frame * 33),
							"X-Age-Ms": "5",
							"X-Encode-Ms": "7.5",
						},
					});
				},
			});

			return { server, bridge: { url: `http://127.0.0.1:${server.port}`, requests } };
		}),
		({ server }) => Effect.promise(() => server.stop(true)),
	).pipe(Effect.map(({ bridge }) => bridge));
