import { Bridge } from "@lamo/tools/bridge";
import { controlSession } from "@lamo/tools/bridge-control";
import { Effect, Schema } from "effect";
import { RunFailed } from "./world-backup.ts";

const Screen = Schema.Struct({ screen: Schema.String });

/** Respawns a dead player, then closes whatever screen the client has open, through the bridge's control session as the runtime's `close-screen` does, so a contestant starts on the game screen. */
export const closeScreen = Effect.scoped(
	Effect.gen(function* () {
		const bridge = yield* Bridge;
		const control = yield* controlSession();

		const open = yield* bridge.call("/screen", Screen);

		if (open.screen === "death") yield* control.apply({ tap: ["respawn"] });

		yield* control.apply({ tap: ["close_screen"] });

		const { screen } = yield* bridge.call("/screen", Screen);

		if (screen !== "world") return yield* new RunFailed({ reason: `the client still shows the ${screen} screen after close_screen` });
	}),
).pipe(
	Effect.catchTags({
		BridgeUnavailable: (error) => new RunFailed({ reason: error.message }),
		Refused: (error) => new RunFailed({ reason: error.message }),
		InputNotTaken: (error) => new RunFailed({ reason: error.message }),
	}),
);
