import { Bridge, BridgeUnavailable } from "@lamo/tools/bridge";
import { type ControlSession, controlSession } from "@lamo/tools/bridge-control";
import type { RconUnavailable } from "@lamo/tools/rcon";
import { CLIENT_JOIN_S, CLIENT_RESTART_S } from "@lamo/tools/client-timing";
import type { GameSet } from "@lamo/tools/site";
import { Clock, Data, Duration, Effect, Ref, Result, Schedule, Schema } from "effect";
import { type Needs, isOnline } from "./contestant.ts";
import { overNewConnection } from "./game.ts";
import type { UnexpectedReply } from "./replies.ts";
import type { ClientReady } from "./run-record.ts";
import { DEFAULT_TICK_RATE } from "./run-spec.ts";

/** The set's client is not one an agent can play through: it does not tick, is not on the server, does not take input, does not reach the game screen or serves no fresh frame. A run fails with it before its agent starts. */
export class ClientNotReady extends Schema.TaggedError<ClientNotReady>()("ClientNotReady", { reason: Schema.String }) {
	override get message(): string {
		return this.reason;
	}
}

const Screen = Schema.Struct({ screen: Schema.String });

/** The client's pace in `/control/status`: the time between its last two ticks (mod/README.md). */
const Pace = Schema.Struct({ tickIntervalMs: Schema.Number });

/** How many times, 100 ms apart, the pace check reads the client's tick interval; their median is its pace, so one late or catch-up tick does not decide it. */
const PACE_READS = 5;

/** How much slower than the server's rate the client may tick: a 20-tick client at 40 is twice as slow, a busy one at 20 is a little slow. */
const PACE_SLACK = 1.5;

/** How many times, 250 ms apart, to look for the death screen to go after the respawn: a client on another machine takes a moment (run 20261121-151834). */
const RESPAWN_POLLS = 20;

/** The oldest latest tick, and the oldest frame served on request, that a ready client has. The client ticks every 50 ms and draws a frame when asked, so 5 s is a stall (#256). */
const STALE_MS = 5000;

/** How long the client tick has to end a no-op input; the input is sent once. */
const NOOP_WITHIN = Duration.seconds(2);

/** How many times a run restarts its client, over both probes, before it gives up. */
const MAX_RESTARTS = 2;

const seconds = (ms: number) => (ms / 1000).toFixed(1);

const tenths = (ms: number) => Math.round(ms * 10) / 10;

/** `read`, asked again while the client answers 503, as one does that has not drawn for a moment, for as long as a stall takes (`STALE_MS`). */
const drawn = <A, E, R>(read: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
	Effect.retry(read, { while: (error) => error instanceof BridgeUnavailable && error.reason === "HTTP 503", schedule: Schedule.spaced("250 millis"), times: STALE_MS / 250 });

/** Respawns a dead player, then closes whatever screen the client has open, through the bridge's control session as the runtime's `close-screen` does, so the agent starts on the game screen. */
const closeScreen = Effect.scoped(
	Effect.gen(function* () {
		const bridge = yield* Bridge;
		const control = yield* controlSession();

		const open = yield* drawn(bridge.call("/screen", Screen));

		if (open.screen === "death") {
			yield* control.apply({ tap: ["respawn"] });

			for (let tries = 0; tries < RESPAWN_POLLS && (yield* drawn(bridge.call("/screen", Screen))).screen === "death"; tries++) yield* Effect.sleep("250 millis");
		}

		yield* control.apply({ tap: ["close_screen"] });

		const { screen } = yield* drawn(bridge.call("/screen", Screen));

		if (screen !== "world") return yield* new ClientNotReady({ reason: `the client still shows the ${screen} screen after close_screen` });
	}),
);

const servingFrames = Effect.gen(function* () {
	const { ageMs } = yield* drawn((yield* Bridge).frame({ format: "jpeg", size: { width: 64, height: 36 } }));

	if (ageMs > STALE_MS) return yield* new ClientNotReady({ reason: `the client served a frame ${seconds(ageMs)} s old` });
});

/** Bridge answers that neither a wait nor a restart changes: the set's token is wrong, or the mod does not take a request from this host. */
const REFUSED = new Set(["HTTP 401", "HTTP 403"]);

const notReady = (error: { readonly message: string }) => new ClientNotReady({ reason: error.message });

/** The bridge refused the evaluator's request, as its status says (`REFUSED`): a restart does not change that, so the probe gives up without one. */
class AccessRefused extends Data.TaggedError("AccessRefused")<{ readonly reason: string }> {}

/** The client ticks slower than the server; a restart starts it with the same settings, so it would tick as slowly. */
class SlowTicks extends Data.TaggedError("SlowTicks")<{ readonly reason: string }> {}

/** A bridge that did not answer leaves the client not ready; one that refused access is `AccessRefused`. */
const unavailable = (error: BridgeUnavailable) => (REFUSED.has(error.reason) ? new AccessRefused({ reason: error.message }) : notReady(error));

/**
 * How long a client that is not up yet gets to come up, and how often it is asked meanwhile, before the probe restarts it: as long as a unit takes to relaunch a client the mod's tick watchdog
 * halted, and the client to boot and join in the time `mc.sh restart-client` gives it (#262).
 */
export const BOOT = { wait: Duration.seconds(CLIENT_RESTART_S + CLIENT_JOIN_S), poll: Duration.seconds(2) } as const;

type Checks = ClientReady["checks"];

const NOT_REACHED: Checks = { ticking: null, in_player_list: null, lease_renewal: null, noop_input: null, game_screen: null, frame_fresh: null };

const START: ClientReady = { attempts: 0, restarts: 0, checks: NOT_REACHED, noop_input_ms: null, lease_rtt_ms: null, failure: null };

/** The probe of an agent's client, in the two steps of a run, and what it found. */
export interface ReadyProbe {
	/** Before the set-up: the client ticks (a client that is not up yet gets `BOOT.wait` to come up and join), its player is in the server's player list, its control lease renews and its tick takes a no-op input. */
	readonly ticking: Effect.Effect<void, ClientNotReady | RconUnavailable | UnexpectedReply, Needs>;
	/** After the set-up: the client shows the game screen, serves a fresh frame and, on a server over 20 ticks a second (`ProbeOptions.tickRate`), ticks about as fast. */
	readonly ready: Effect.Effect<void, ClientNotReady, Needs>;
	/** What the probe did so far; null before it ran. */
	readonly result: Effect.Effect<ClientReady | null>;
}

/** How a probe restarts the client and when. */
export interface ProbeOptions {
	readonly restart: Effect.Effect<void, ClientNotReady, Needs>;
	/** Whether the second step may restart the client. A restart there does not redo the set-up, and it can take minutes: free play, whose day goes on from the set-up, fails instead. */
	readonly restartAfterSetUp: boolean;
	/** How long the first step waits for a client that is not up yet, and how often it asks; `BOOT` by default. */
	readonly boot?: { readonly wait: Duration.Input; readonly poll: Duration.Input };
	/** The server's ticks a second in the run, which the set-up sets: over 20 the client must tick about as often, so the world does not run faster than the player. */
	readonly tickRate: number;
}

/**
 * The probe of `set`'s client. A step that finds the client not ready restarts it with `restart` and runs again, up to `MAX_RESTARTS` restarts in all, and then fails with `ClientNotReady`,
 * naming the set and its player and why. A fault that is not the client's (the server's RCON) is not retried, and a bridge that refuses the evaluator's request fails the probe without a restart.
 */
export const readyProbe = (set: GameSet, { restart, restartAfterSetUp, boot = BOOT, tickRate }: ProbeOptions): Effect.Effect<ReadyProbe> =>
	Effect.gen(function* () {
		const state = yield* Ref.make(START);
		const change = (update: (before: ClientReady) => ClientReady) => Ref.update(state, update);
		const mark = (name: keyof Checks, passed: boolean) => change((before) => ({ ...before, checks: { ...before.checks, [name]: passed } }));

		/** `check`, with whether it passed kept for the record. */
		const checked = <A, E, R>(name: keyof Checks, check: Effect.Effect<A, E, R>) =>
			check.pipe(
				Effect.tap(() => mark(name, true)),
				Effect.tapError(() => mark(name, false)),
			);

		const giveUp = (reason: string) =>
			Effect.gen(function* () {
				const { restarts } = yield* Ref.get(state);
				const message = `set ${set.name}: the client of ${set.player} is not ready after ${restarts} restart${restarts === 1 ? "" : "s"}: ${reason}`;

				yield* change((before) => ({ ...before, failure: message }));

				return yield* new ClientNotReady({ reason: message });
			});

		/** Runs `probe` with the checks of `names` cleared, and, when `mayRestart`, again after a restart when it finds the client not ready. */
		const attempts = <E>(
			names: ReadonlyArray<keyof Checks>,
			mayRestart: boolean,
			probe: Effect.Effect<void, E | ClientNotReady | AccessRefused | SlowTicks, Needs>,
		): Effect.Effect<void, E | ClientNotReady, Needs> => {
			const attempt: Effect.Effect<void, E | ClientNotReady, Needs> = Effect.suspend(() =>
				Effect.andThen(
					change((before) => ({ ...before, attempts: before.attempts + 1, checks: { ...before.checks, ...Object.fromEntries(names.map((name) => [name, null])) } })),
					probe,
				).pipe(
					Effect.catch((error) => {
						if (error instanceof AccessRefused) return giveUp(`${error.reason}; a restart does not change a refusal`);

						if (error instanceof SlowTicks) return giveUp(error.reason);

						if (!(error instanceof ClientNotReady)) return Effect.fail(error);

						return Effect.gen(function* () {
							if (!mayRestart) return yield* giveUp(`${error.reason}; this run restarts no client after its set-up`);

							if ((yield* Ref.get(state)).restarts >= MAX_RESTARTS) return yield* giveUp(error.reason);
							yield* change((before) => ({ ...before, restarts: before.restarts + 1 }));
							yield* restart.pipe(Effect.catch((failed) => giveUp(`${error.reason}; ${failed.reason}`)));

							return yield* attempt;
						});
					}),
				),
			);

			return attempt;
		};

		/**
		 * Why the client is not up yet: its bridge does not answer, its mod has not ticked (no `tick_age_ms` before the first tick) or its player is not in the server's player list yet;
		 * undefined once it is up. A client whose tick is stale is not booting, and fails at once (#256).
		 */
		const notUpYet = Effect.gen(function* () {
			const health = yield* Effect.result((yield* Bridge).health);
			const age = Result.isSuccess(health) ? health.success.tick_age_ms : undefined;

			yield* change((before) => ({ ...before, checks: { ...before.checks, ticking: age !== undefined && age <= STALE_MS, in_player_list: null } }));

			if (Result.isFailure(health) && REFUSED.has(health.failure.reason)) return yield* new AccessRefused({ reason: health.failure.message });

			if (age === undefined) return Result.isFailure(health) ? health.failure.message : "the client has not ticked, or its mod reports no tick_age_ms in /health: install the current mod";

			if (age > STALE_MS) return yield* new ClientNotReady({ reason: `the client has not ticked for ${seconds(age)} s` });
			const listed = yield* overNewConnection(isOnline(set.player));

			yield* mark("in_player_list", listed);

			return listed ? undefined : `${set.player} is not in the player list of set ${set.name}'s server`;
		});

		/** Asks `notUpYet` every `boot.poll` until the client is up, and fails with its last reason once `boot.wait` has passed, so a client that is still booting is not restarted. */
		const booted = Effect.gen(function* () {
			const until = (yield* Clock.currentTimeMillis) + Duration.toMillis(boot.wait);

			while (true) {
				const waiting = yield* notUpYet;

				if (waiting === undefined) return;

				if ((yield* Clock.currentTimeMillis) >= until) return yield* new ClientNotReady({ reason: `${waiting}, after ${seconds(Duration.toMillis(boot.wait))} s` });
				yield* Effect.sleep(boot.poll);
			}
		});

		const noopInput = (control: ControlSession) =>
			Effect.gen(function* () {
				const [took, ended] = yield* Effect.timed(control.apply({}));

				if (ended.state !== "applied") return yield* new ClientNotReady({ reason: `the client tick ${ended.state} a no-op input${ended.reason === undefined ? "" : `: ${ended.reason}`}` });

				yield* change((before) => ({ ...before, noop_input_ms: tenths(Duration.toMillis(took)) }));
			});

		const controlled = Effect.scoped(
			Effect.gen(function* () {
				const control = yield* controlSession({ wait: NOOP_WITHIN, leaseMs: set.controlLeaseMs });
				const rtt = yield* checked("lease_renewal", control.renewRtt);

				yield* change((before) => ({ ...before, lease_rtt_ms: tenths(rtt) }));
				yield* checked("noop_input", noopInput(control));
			}),
		).pipe(
			Effect.catchTags({
				BridgeUnavailable: unavailable,
				Refused: notReady,
				InputNotTaken: () => new ClientNotReady({ reason: `the client tick did not take a no-op input within ${Duration.toSeconds(NOOP_WITHIN)} s` }),
			}),
		);

		const early = Effect.gen(function* () {
			yield* booted;
			yield* controlled;
		});

		/** The pace is checked only over 20 ticks a second, where only a client with the mod's fast ticks keeps up. */
		const paced = tickRate > DEFAULT_TICK_RATE;

		/** The median of `PACE_READS` tick intervals, which may be at most `PACE_SLACK` times the server's. */
		const keepsPace = Effect.gen(function* () {
			const bridge = yield* Bridge;
			const intervals: Array<number> = [];

			for (let read = 0; read < PACE_READS; read++) {
				if (read > 0) yield* Effect.sleep("100 millis");
				intervals.push((yield* bridge.call("/control/status", Pace)).tickIntervalMs);
			}

			const pace = intervals.toSorted((a, b) => a - b)[Math.floor(PACE_READS / 2)] ?? 0;
			const serverMs = 1000 / tickRate;

			yield* change((before) => ({ ...before, tick_interval_ms: pace }));

			if (pace > serverMs * PACE_SLACK) {
				return yield* new SlowTicks({
					reason: `the client ticks every ${pace} ms, the server every ${tenths(serverMs)} ms (${tickRate} a second): it needs the mod's fast ticks (MC_CLIENT_FAST_TICKS=true in the set's settings)`,
				});
			}
		});

		const late = Effect.gen(function* () {
			yield* checked("game_screen", closeScreen);
			yield* checked("frame_fresh", servingFrames);

			if (paced) yield* checked("tick_pace", keepsPace);
		}).pipe(Effect.catchTags({ BridgeUnavailable: unavailable, BridgeBusy: notReady, Refused: notReady, InputNotTaken: notReady }));

		return {
			ticking: attempts(["ticking", "in_player_list", "lease_renewal", "noop_input"], true, early),
			ready: attempts<never>(["game_screen", "frame_fresh", ...(paced ? ["tick_pace" as const] : [])], restartAfterSetUp, late),
			result: Effect.map(Ref.get(state), (found) => (found.attempts === 0 ? null : found)),
		} satisfies ReadyProbe;
	});
