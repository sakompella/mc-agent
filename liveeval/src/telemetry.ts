import { Rcon, type RconUnavailable } from "@lamo/tools/rcon";
import { Remote } from "@lamo/tools/remote";
import type { GameSet } from "@lamo/tools/site";
import { Clock, Context, Effect, Layer, Option, Schema } from "effect";
import { contentLines } from "@lamo/core/lines";
import { round } from "@lamo/core/python-numbers";

const CLOCK_PINGS = 5;

/** The telemetry plugin (server-plugin/lamo-telemetry) is not installed, not loaded, or refused the command. */
export class TelemetryUnavailable extends Schema.TaggedError<TelemetryUnavailable>()("TelemetryUnavailable", { reason: Schema.String }) {
	override get message(): string {
		return this.reason;
	}
}

const text = Schema.optionalKey(Schema.NullOr(Schema.String));

/** A `/lamo` reply: JSON with `ok`, and the fields of `run status`, `run stop` and `world create` the runner reads. */
const Reply = Schema.fromJsonString(
	Schema.Struct({
		ok: Schema.optionalKey(Schema.Boolean),
		error: text,
		active: Schema.optionalKey(Schema.Boolean),
		run: text,
		server_ms: Schema.optionalKey(Schema.Number),
		dropped: Schema.optionalKey(Schema.Number),
		io_errors: Schema.optionalKey(Schema.Number),
		server_version: text,
		plugin_version: text,
		plugin_sha256: text,
		spawn: Schema.optionalKey(Schema.Struct({ x: Schema.Int, y: Schema.Int, z: Schema.Int })),
	}),
);

export type LamoReply = typeof Reply.Type;

const decodeReply = Schema.decodeUnknownOption(Reply);

/** `/lamo ARGS` over RCON. */
export const lamo = (args: string): Effect.Effect<LamoReply, TelemetryUnavailable | RconUnavailable, Rcon> =>
	Effect.flatMap(
		Rcon.use((rcon) => rcon.command(`lamo ${args}`)),
		(text): Effect.Effect<LamoReply, TelemetryUnavailable> => {
			const reply = decodeReply(text.trim());

			if (Option.isNone(reply)) return Effect.fail(new TelemetryUnavailable({ reason: `/lamo ${args}: ${text.trim().slice(0, 120) || "empty reply"}` }));

			if (reply.value.ok !== true) return Effect.fail(new TelemetryUnavailable({ reason: `/lamo ${args}: ${reply.value.error ?? "refused"}` }));

			return Effect.succeed(reply.value);
		},
	);

/** The server's run id is the run directory's name, cleaned and capped. */
export const serverRunId = (runId: string): string => runId.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 80);

/** Server clock minus this machine's, from the ping with the shortest round trip. */
export interface ClockOffset {
	readonly seconds: number;
	readonly rttMs: number;
}

const measureClock = Effect.gen(function* () {
	let best: ClockOffset | undefined;

	for (let ping = 0; ping < CLOCK_PINGS; ping++) {
		const before = yield* Clock.currentTimeMillis;
		const status = yield* lamo("run status");
		const after = yield* Clock.currentTimeMillis;
		const offset = { seconds: (status.server_ms ?? Number.NaN) / 1000 - (before + after) / 2000, rttMs: after - before };

		if (best === undefined || offset.rttMs < best.rttMs) best = offset;
	}

	return best ?? { seconds: 0, rttMs: 0 };
});

/**
 * Callers hold the arena lock, so a run still open belongs to a process that died: it is closed first. The plugin tracks the set's player, and `players` besides
 * (a team run's) while the run is open.
 */
export const startRun = (runId: string, players: ReadonlyArray<string> = []) =>
	Effect.gen(function* () {
		const open = yield* lamo("run status");

		if (open.active === true) {
			yield* Effect.logWarning(`closing run ${open.run ?? "?"} left open by an earlier process`);
			yield* lamo("run stop");
		}

		const clock = yield* measureClock;

		yield* lamo(`run start ${[runId, ...players].join(" ")}`);

		return { status: "recording", clock_offset_s: round(clock.seconds, 4), clock_rtt_ms: round(clock.rttMs, 1) };
	});

export const stopRun = lamo("run stop");

/** After this run's start: the plugin gives the player Resistance V for `seconds` after each respawn. */
export const protectRespawns = (seconds: number) => lamo(`respawn protect ${seconds}`);

/** What the server says of itself in `/lamo run status`: Paper's version and the plugin's release and jar. None where it did not say. */
export const serverVersions = lamo("run status").pipe(
	Effect.map((status) => ({ paper: status.server_version ?? null, telemetry_plugin: status.plugin_version ?? null, telemetry_plugin_sha256: status.plugin_sha256 ?? null })),
	Effect.catchTag("TelemetryUnavailable", () => Effect.succeed({ paper: null, telemetry_plugin: null, telemetry_plugin_sha256: null })),
);

/**
 * One line of a run's `server.jsonl`, as the telemetry plugin writes it (server-plugin/lamo-telemetry, `Json.line`): the tick, the server's
 * epoch milliseconds, the player (null for the run's own events) and the type, then that type's fields.
 */
export const ServerEvent = Schema.StructWithRest(Schema.Struct({ tick: Schema.Number, ms: Schema.Number, player: Schema.NullOr(Schema.String), type: Schema.String }), [
	Schema.Record(Schema.String, Schema.Json),
]);

export type ServerEvent = typeof ServerEvent.Type;

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(ServerEvent));

/** The events of a `server.jsonl` text; a line that is not one (a write cut short by a crash) is left out. */
export const serverEvents = (text: string): ReadonlyArray<ServerEvent> => contentLines(text).flatMap((line) => Option.toArray(decodeLine(line)));

/** The server's recorded runs: the plugin writes one file per run on the server host. */
export class Telemetry extends Context.Service<Telemetry, { events(serverRun: string): Effect.Effect<string, TelemetryUnavailable> }>()("lamo/liveeval/Telemetry") {
	/** Read on the set's server host, under `MC_SERVER_DIR`, as tools/mc.sh lays it out: this checkout for a local server; over ssh the set must name it. */
	static readonly layer = (set: GameSet, root: string): Layer.Layer<Telemetry, never, Remote> =>
		Layer.effect(
			Telemetry,
			Effect.gen(function* () {
				const remote = yield* Remote;
				const serverDir = set.serverDir ?? (set.serverSsh === undefined ? root : undefined);

				return Telemetry.of({
					events: (serverRun) =>
						serverDir === undefined
							? Effect.fail(new TelemetryUnavailable({ reason: `set ${set.name} reaches its server over ssh but sets no MC_SERVER_DIR, the server directory on the ssh host` }))
							: remote.read("server", `${serverDir}/server/plugins/LamoTelemetry/runs/${serverRun}.jsonl`).pipe(Effect.mapError((error) => new TelemetryUnavailable({ reason: error.message }))),
				});
			}),
		);
}
