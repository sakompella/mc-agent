import type { GameSet } from "@lamo/tools/site";
import { Effect, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { ClientNotReady } from "./client-ready.ts";

/** `restart-client` waits up to 90 s for the player to join, in up to three starts (`tools/src/mc.ts`). */
const RESTART_LIMIT = "8 minutes";

/** The end of what the command said, enough to tell why it failed. */
const TAIL_CHARS = 300;

/** Restarts the set's client with `tools/mc.sh --set NAME restart-client`, which knows a Linux client's unit or `run.sh` and a Mac client's LaunchAgent over ssh, and which waits for the player to join the server. */
export const restartClient = (root: string, set: GameSet): Effect.Effect<void, ClientNotReady, ChildProcessSpawner.ChildProcessSpawner> => {
	const failed = (why: string) => new ClientNotReady({ reason: `restarting the client of set ${set.name} (tools/mc.sh --set ${set.name} restart-client) failed: ${why}` });

	return Effect.scoped(
		Effect.gen(function* () {
			const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
			const handle = yield* spawner.spawn(ChildProcess.make("bash", [`${root}/tools/mc.sh`, "--set", set.name, "restart-client"], { cwd: root, stdin: "ignore" }));

			const [stdout, stderr, exitCode] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode], {
				concurrency: "unbounded",
			});

			if (exitCode !== 0) return yield* failed(`exit ${exitCode}: ${(stderr.trim() || stdout.trim()).slice(-TAIL_CHARS)}`);
		}),
	).pipe(
		Effect.mapError((error) => (error instanceof ClientNotReady ? error : failed(error.message))),
		Effect.timeoutOrElse({ duration: RESTART_LIMIT, orElse: () => Effect.fail(failed(`no end after ${RESTART_LIMIT}`)) }),
	);
};
