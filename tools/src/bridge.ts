import { Context, Duration, Effect, FileSystem, Layer, Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import type { GameSet } from "./site.ts";

const DEFAULT_TIMEOUT = Duration.seconds(5);

/** `url` is absent when the set has no client, so no bridge. */
export class BridgeUnavailable extends Schema.TaggedError<BridgeUnavailable>()("BridgeUnavailable", {
	url: Schema.optional(Schema.String),
	reason: Schema.String,
}) {
	override get message(): string {
		return this.url === undefined ? this.reason : `bridge ${this.url}: ${this.reason}`;
	}
}

/** The bridge has two encoder slots and answers 429 when both are busy. */
export class BridgeBusy extends Schema.TaggedError<BridgeBusy>()("BridgeBusy", {
	url: Schema.String,
}) {
	override get message(): string {
		return `bridge ${this.url}: both encoder slots are busy`;
	}
}

/** What `GET /health` says of the client (mod/README.md), by the names the mod writes. */
export const Health = Schema.Struct({
	ok: Schema.Boolean,
	minecraft_version: Schema.String,
	mod_version: Schema.String,
	mod_sha256: Schema.optional(Schema.String),
	renderer: Schema.String,
	window_width: Schema.Int,
	window_height: Schema.Int,
	fov: Schema.Number,
	gamma: Schema.optional(Schema.Number),
	fps: Schema.optional(Schema.Number),
	throttle_reason: Schema.optional(Schema.String),
	fps_limit: Schema.optional(Schema.Number),
	display_ms: Schema.optional(Schema.Number),
	tick_age_ms: Schema.optional(Schema.Number),
});

export type Health = Schema.Schema.Type<typeof Health>;

const FrameHeaders = Schema.Struct({
	"x-frame-id": Schema.FiniteFromString,
	"x-screen-id": Schema.FiniteFromString,
	"x-captured-at-ms": Schema.FiniteFromString,
	"x-age-ms": Schema.FiniteFromString,
	"x-encode-ms": Schema.FiniteFromString,
	"x-source-width": Schema.optionalKey(Schema.FiniteFromString),
	"x-source-height": Schema.optionalKey(Schema.FiniteFromString),
});

/** What the client's screen looked like at `capturedAtMs` (ms since the epoch, the client's clock), as the bridge encoded it. */
export interface Frame {
	readonly bytes: Uint8Array;
	readonly frameId: number;
	readonly screenId: number;
	readonly capturedAtMs: number;
	/** How old the frame was when the bridge served it, by the client's clock. */
	readonly ageMs: number;
	readonly encodeMs: number;
	/** The size the client rendered at, before the bridge scaled it. */
	readonly source: { readonly width: number; readonly height: number } | undefined;
}

export interface FrameQuery {
	readonly format: "jpeg" | "png";
	readonly size: "source" | { readonly width: number; readonly height: number };
	readonly quality?: number;
	readonly level?: number;
}

export type Json = string | number | boolean | null | ReadonlyArray<Json> | { readonly [key: string]: Json };

export class Bridge extends Context.Service<
	Bridge,
	{
		readonly health: Effect.Effect<Health, BridgeUnavailable>;
		frame(query: FrameQuery): Effect.Effect<Frame, BridgeUnavailable | BridgeBusy>;
		/** A route that answers JSON: a POST when `body` is given, else a GET. 2xx and 409 are answers (the control session's refusals are 409); any other status is `BridgeUnavailable`. */
		call<A, I>(path: string, answer: Schema.Codec<A, I>, body?: Json): Effect.Effect<A, BridgeUnavailable>;
	}
>()("lamo/tools/Bridge") {
	/** The bridge of `set`, with the token from the set's token file. Each call, body included, gives up after `timeout`. */
	static readonly layer = (set: GameSet, timeout: Duration.Input = DEFAULT_TIMEOUT): Layer.Layer<Bridge, BridgeUnavailable, FileSystem.FileSystem | HttpClient.HttpClient> =>
		Layer.effect(
			Bridge,
			Effect.gen(function* () {
				const { bridgeUrl: url, bridgeTokenFile: tokenFile } = set;

				if (url === undefined || tokenFile === undefined) return yield* new BridgeUnavailable({ reason: `set ${set.name} has no client (no MC_CLIENT_PORT)` });

				const unavailable = (reason: string): BridgeUnavailable => new BridgeUnavailable({ url, reason });
				const fs = yield* FileSystem.FileSystem;

				const token = yield* fs.readFileString(tokenFile).pipe(
					Effect.map((text) => Redacted.make(text.trim())),
					Effect.mapError((error) => unavailable(`token file ${tokenFile}: ${error.message}`)),
				);

				const client = (yield* HttpClient.HttpClient).pipe(HttpClient.mapRequest((request) => HttpClientRequest.bearerToken(request, token)));

				const get = (path: string): Effect.Effect<HttpClientResponse.HttpClientResponse, BridgeUnavailable> => client.get(`${url}${path}`).pipe(Effect.mapError((error) => unavailable(error.message)));

				const withinTimeout = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E | BridgeUnavailable> =>
					effect.pipe(Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail(unavailable("timed out")) }));

				const answered = Effect.fn("Bridge.answered")(function* (path: string, accepted: ReadonlyArray<number> = [200]) {
					const response = yield* get(path);

					if (response.status === 429) return yield* new BridgeBusy({ url });

					if (!accepted.includes(response.status)) return yield* unavailable(`HTTP ${response.status}`);

					return response;
				});

				// A client whose tick is stale answers 503 with the same fields and `ok: false`: the readers need its tick_age_ms.
				const health = answered("/health", [200, 503]).pipe(
					Effect.flatMap(HttpClientResponse.schemaBodyJson(Health)),
					Effect.catchTag(["HttpClientError", "SchemaError"], (error) => Effect.fail(unavailable(error.message))),
					Effect.catchTag("BridgeBusy", () => Effect.fail(unavailable("HTTP 429"))),
					withinTimeout,
				);

				const frame = Effect.fn("Bridge.frame")(function* (query: FrameQuery) {
					return yield* readFrame(query).pipe(withinTimeout);
				});

				const readFrame = Effect.fn("Bridge.readFrame")(function* (query: FrameQuery) {
					const size = query.size === "source" ? "size=source" : `width=${query.size.width}&height=${query.size.height}`;
					const quality = query.quality === undefined ? "" : `&quality=${query.quality}`;
					const level = query.level === undefined ? "" : `&level=${query.level}`;
					const response = yield* answered(`/frame?format=${query.format}&${size}${quality}${level}`);
					const headers = yield* HttpClientResponse.schemaHeaders(FrameHeaders)(response).pipe(Effect.mapError((error) => unavailable(error.message)));
					const body = yield* response.arrayBuffer.pipe(Effect.mapError((error) => unavailable(error.message)));

					return {
						bytes: new Uint8Array(body),
						frameId: headers["x-frame-id"],
						screenId: headers["x-screen-id"],
						capturedAtMs: headers["x-captured-at-ms"],
						ageMs: headers["x-age-ms"],
						encodeMs: headers["x-encode-ms"],
						source: headers["x-source-width"] === undefined || headers["x-source-height"] === undefined ? undefined : { width: headers["x-source-width"], height: headers["x-source-height"] },
					};
				});

				const call = <A, I>(path: string, answer: Schema.Codec<A, I>, body?: Json): Effect.Effect<A, BridgeUnavailable> =>
					Effect.gen(function* () {
						const request = body === undefined ? HttpClientRequest.get(`${url}${path}`) : HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post(`${url}${path}`), body);
						const response = yield* client.execute(request).pipe(Effect.mapError((error) => unavailable(error.message)));

						if ((response.status < 200 || response.status >= 300) && response.status !== 409) return yield* unavailable(`HTTP ${response.status}`);

						return yield* HttpClientResponse.schemaBodyJson(answer)(response).pipe(Effect.mapError((error) => unavailable(error.message)));
					}).pipe(withinTimeout);

				return Bridge.of({ health, frame, call });
			}),
		);
}
