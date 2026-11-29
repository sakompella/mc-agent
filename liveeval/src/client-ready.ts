import { Bridge } from "@lamo/tools/bridge";
import { controlSession } from "@lamo/tools/bridge-control";
import { Effect, Schema } from "effect";

/** The set's client is not one an agent can play through: it does not tick, does not reach the game screen or serves no fresh frame. A run fails with it before its agent starts. */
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

const seconds = (ms: number) => (ms / 1000).toFixed(1);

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

/** Checks, through the set's bridge, that the client ticked lately, so a wedged client fails the run before its set-up (#256). */
export const clientTicking = Effect.gen(function* () {
	const { tick_age_ms: age } = yield* (yield* Bridge).health;

	if (age === undefined) return yield* new ClientNotReady({ reason: "the client's mod reports no tick_age_ms in /health: install the current mod" });

	if (age > STALE_MS) return yield* new ClientNotReady({ reason: `the client has not ticked for ${seconds(age)} s` });
}).pipe(Effect.catchTag("BridgeUnavailable", notReady));

/** Brings the client to the game screen through the set's bridge and checks that it serves fresh frames, so the agent starts on a client it can play through. */
export const readyClient = Effect.andThen(closeScreen, servingFrames).pipe(Effect.catchTags({ BridgeUnavailable: notReady, BridgeBusy: notReady, Refused: notReady, InputNotTaken: notReady }));
