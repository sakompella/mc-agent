import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { connectionFile, cutReplay, type Window } from "@lamo/tools/replay-cut";
import { type GameSet, replaySpool } from "@lamo/tools/site";
import { Console, Effect } from "effect";

/** `recordings.replay` of a run record: the player's replay of the run, beside the record, and the connection file it was cut from. */
export interface RunReplay {
	readonly file: string;
	readonly bytes: number;
	readonly source: string;
}

/**
 * Cuts `player`'s replay of the run in `window` from the recording proxy's spool of `server` into `runDir/replays/PLAYER.mcpr` (`tools/src/replay-cut.ts`).
 * Undefined when the server's set records no replays (no MC_REPLAY_PORT) or no connection of the player was open in the window. A cut that fails is reported and
 * left out: it never fails the run.
 */
export const runReplay = (root: string, server: GameSet, player: string, window: Window, runDir: string): Effect.Effect<RunReplay | undefined> =>
	server.replayPort === undefined
		? Effect.succeed(undefined)
		: Effect.tryPromise(async () => {
				const found = await connectionFile(replaySpool(root, server), player, window);

				if (found === undefined) return undefined;

				const file = join("replays", `${player}.mcpr`);

				await mkdir(join(runDir, "replays"), { recursive: true });

				const written = await cutReplay(found.path, window, join(runDir, file));

				return written === undefined ? undefined : { file, bytes: (await stat(join(runDir, file))).size, source: found.path };
			}).pipe(Effect.catch((error) => Effect.as(Console.error(`replay of ${player} not cut: ${error.message}`), undefined)));
