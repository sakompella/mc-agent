import type { GameSet } from "@lamo/tools/site";
import { Effect } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { ClientNotReady } from "./client-ready.ts";
import { mcSh } from "./mc-sh.ts";

/** `restart-client` waits up to 90 s for the player to join, in up to three starts (`tools/src/mc.ts`). */
const RESTART_LIMIT = "8 minutes";

/** Restarts the set's client with `tools/mc.sh --set NAME restart-client`, which knows a Linux client's unit or `run.sh` and a Mac client's LaunchAgent over ssh, and which waits for the player to join the server. */
export const restartClient = (root: string, set: GameSet): Effect.Effect<void, ClientNotReady, ChildProcessSpawner.ChildProcessSpawner> => {
	const failed = (why: string) => new ClientNotReady({ reason: `restarting the client of set ${set.name} (tools/mc.sh --set ${set.name} restart-client) failed: ${why}` });

	return mcSh(root, set, "restart-client").pipe(
		Effect.mapError((error) => failed(error.why)),
		Effect.timeoutOrElse({ duration: RESTART_LIMIT, orElse: () => Effect.fail(failed(`no end after ${RESTART_LIMIT}`)) }),
	);
};
