import { Bridge } from "@lamo/tools/bridge";
import { type ControlSession, controlSession } from "@lamo/tools/bridge-control";
import type { RconUnavailable } from "@lamo/tools/rcon";
import type { GameSet } from "@lamo/tools/site";
import { Clock, Duration, Effect, Ref, Result, Schema } from "effect";
import { type Needs, isOnline } from "./contestant.ts";
import { overNewConnection } from "./game.ts";
import type { UnexpectedReply } from "./replies.ts";
import type { ClientReady } from "./run-record.ts";

/** The set's client is not one an agent can play through: it does not tick, is not on the server, does not take input, does not reach the game screen or serves no fresh frame. A run fails with it before its agent starts. */
export class ClientNotReady extends Schema.TaggedError<ClientNotReady>()("ClientNotReady", { reason: Schema.String }) {
	override get message(): string {
		return this.reason;
	}
}

const Screen = Schema.Struct({ screen: Schema.String });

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

/** Respawns a dead player, then closes whatever screen the client has open, through the bridge's control session as the runtime's `close-screen` does, so the agent starts on the game screen. */
const closeScreen = Effect.scoped(
	Effect.gen(function* () {
		const bridge = yield* Bridge;
		const control = yield* controlSession();

		const open = yield* bridge.call("/screen", Screen);

		if (open.screen === "death") {
			yield* control.apply({ tap: ["respawn"] });

			for (let tries = 0; tries < RESPAWN_POLLS && (yield* bridge.call("/screen", Screen)).screen === "death"; tries++) yield* Effect.sleep("250 millis");
		}

		yield* control.apply({ tap: ["close_screen"] });

		const { screen } = yield* bridge.call("/screen", Screen);

		if (screen !== "world") return yield* new ClientNotReady({ reason: `the client still shows the ${screen} screen after close_screen` });
	}),
);

const servingFrames = Effect.gen(function* () {
	const { ageMs } = yield* (yield* Bridge).frame({ format: "jpeg", size: { width: 64, height: 36 } });

	if (ageMs > STALE_MS) return yield* new ClientNotReady({ reason: `the client served a frame ${seconds(ageMs)} s old` });
});

const notReady = (error: { readonly message: string }) => new ClientNotReady({ reason: error.message });

/** How long a client that is not up yet gets to come up before the probe restarts it. A unit relaunches a client the mod's tick watchdog halted 30 s after it exits, and the client then boots (#262). */
export const BOOT_WAIT = Duration.seconds(60);

/** How often the probe asks a client that is not up yet. */
const BOOT_POLL = Duration.seconds(2);

/**
 * Checks, through the set's bridge, that the client ticked lately, so a wedged client fails the run before its set-up (#256). A client that is not up yet, whose bridge does not answer or whose mod
 * has not ticked (no `tick_age_ms` before the first tick), is asked again until `bootWait` has passed, so a client that is still booting is not restarted.
 */
const clientTicking = (bootWait: Duration.Input) =>
	Effect.gen(function* () {
		const bridge = yield* Bridge;
		const until = (yield* Clock.currentTimeMillis) + Duration.toMillis(bootWait);

		while (true) {
			const health = yield* Effect.result(bridge.health);
			const age = Result.isSuccess(health) ? health.success.tick_age_ms : undefined;

			if (age !== undefined) return age > STALE_MS ? yield* new ClientNotReady({ reason: `the client has not ticked for ${seconds(age)} s` }) : undefined;

			if ((yield* Clock.currentTimeMillis) >= until) {
				const waited = seconds(Duration.toMillis(bootWait));

				return yield* new ClientNotReady({
					reason: Result.isFailure(health)
						? `${health.failure.message}, for ${waited} s`
						: `the client has not ticked in ${waited} s, or its mod reports no tick_age_ms in /health: install the current mod`,
				});
			}

			yield* Effect.sleep(BOOT_POLL);
		}
	});

type Checks = ClientReady["checks"];

const NOT_REACHED: Checks = { ticking: null, in_player_list: null, lease_renewal: null, noop_input: null, game_screen: null, frame_fresh: null };

const START: ClientReady = { attempts: 0, restarts: 0, checks: NOT_REACHED, noop_input_ms: null, lease_rtt_ms: null, failure: null };

/** The probe of an agent's client, in the two steps of a run, and what it found. */
export interface ReadyProbe {
	/** Before the set-up: the client ticks (a client that is not up yet gets `BOOT_WAIT` to come up), its player is in the server's player list, its control lease renews and its tick takes a no-op input. */
	readonly ticking: Effect.Effect<void, ClientNotReady | RconUnavailable | UnexpectedReply, Needs>;
	/** After the set-up: the client shows the game screen and serves a fresh frame. */
	readonly ready: Effect.Effect<void, ClientNotReady, Needs>;
	/** What the probe did so far; null before it ran. */
	readonly result: Effect.Effect<ClientReady | null>;
}

/** How a probe restarts the client and when. */
export interface ProbeOptions {
	readonly restart: Effect.Effect<void, ClientNotReady, Needs>;
	/** Whether the second step may restart the client. A restart there does not redo the set-up, and it can take minutes: free play, whose day goes on from the set-up, fails instead. */
	readonly restartAfterSetUp: boolean;
	/** How long the first step waits for a client that is not up yet; `BOOT_WAIT` by default. */
	readonly bootWait?: Duration.Input;
}

/**
 * The probe of `set`'s client. A step that finds the client not ready restarts it with `restart` and runs again, up to `MAX_RESTARTS` restarts in all, and then fails with `ClientNotReady`,
 * naming the set and its player and why. A fault that is not the client's (the server's RCON) is not retried.
 */
export const readyProbe = (set: GameSet, { restart, restartAfterSetUp, bootWait = BOOT_WAIT }: ProbeOptions): Effect.Effect<ReadyProbe> =>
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

		/** Runs `probe` with the checks of `names` cleared, and, where `restarts` lets it, after a restart again when it finds the client not ready. */
		const attempts = <E>(names: ReadonlyArray<keyof Checks>, restarts: boolean, probe: Effect.Effect<void, E | ClientNotReady, Needs>): Effect.Effect<void, E | ClientNotReady, Needs> => {
			const attempt: Effect.Effect<void, E | ClientNotReady, Needs> = Effect.suspend(() =>
				Effect.andThen(
					change((before) => ({ ...before, attempts: before.attempts + 1, checks: { ...before.checks, ...Object.fromEntries(names.map((name) => [name, null])) } })),
					probe,
				).pipe(
					Effect.catch((error) => {
						if (!(error instanceof ClientNotReady)) return Effect.fail(error);

						return Effect.gen(function* () {
							if (!restarts) return yield* giveUp(`${error.reason}; this run restarts no client after its set-up`);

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

		const listed = Effect.gen(function* () {
			if (!(yield* overNewConnection(isOnline(set.player)))) return yield* new ClientNotReady({ reason: `${set.player} is not in the player list of set ${set.name}'s server` });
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
				BridgeUnavailable: notReady,
				Refused: notReady,
				InputNotTaken: () => new ClientNotReady({ reason: `the client tick did not take a no-op input within ${Duration.toSeconds(NOOP_WITHIN)} s` }),
			}),
		);

		const early = Effect.gen(function* () {
			yield* checked("ticking", clientTicking(bootWait));
			yield* checked("in_player_list", listed);
			yield* controlled;
		});

		const late = Effect.gen(function* () {
			yield* checked("game_screen", closeScreen);
			yield* checked("frame_fresh", servingFrames);
		}).pipe(Effect.catchTags({ BridgeUnavailable: notReady, BridgeBusy: notReady, Refused: notReady, InputNotTaken: notReady }));

		return {
			ticking: attempts(["ticking", "in_player_list", "lease_renewal", "noop_input"], true, early),
			ready: attempts(["game_screen", "frame_fresh"], restartAfterSetUp, late),
			result: Effect.map(Ref.get(state), (found) => (found.attempts === 0 ? null : found)),
		} satisfies ReadyProbe;
	});
