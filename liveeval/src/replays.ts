import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { connectionFiles, cutReplay, type Window } from "@lamo/tools/replay-cut";
import { type GameSet, replaySpool } from "@lamo/tools/site";
import { Console, Effect } from "effect";

/** `recordings.replay` of a run record: the player's replay of the run, beside the record, and the connection files (parts) it was cut from. */
export interface RunReplay {
	readonly file: string;
	readonly bytes: number;
	readonly sources: ReadonlyArray<string>;
	/** The files of the player's later connections in the run, when it reconnected: the replay ends where the first one did. */
	readonly left_out?: ReadonlyArray<string>;
}

/** The player's connections in the recording proxy's spool of `server` that `window` may cover, each as its files (`connectionFiles`); none when the server's set records no replays (no MC_REPLAY_PORT). */
export const replaySources = (root: string, server: GameSet, player: string, window: Window): Promise<ReadonlyArray<ReadonlyArray<string>>> =>
	server.replayPort === undefined ? Promise.resolve([]) : connectionFiles(replaySpool(root, server), player, window);

/**
 * Cuts `player`'s replay of the run in `window` from the recording proxy's spool of `server` into `runDir/replays/PLAYER.mcpr` (`tools/src/replay-cut.ts`).
 * It is cut from the first of the player's connections with a record in the window. Undefined when the server's set records no replays (no MC_REPLAY_PORT) or none has one. A cut that fails is reported and
 * left out: it never fails the run.
 */
export const runReplay = (root: string, server: GameSet, player: string, window: Window, runDir: string): Effect.Effect<RunReplay | undefined> =>
	Effect.tryPromise(async () => {
		const connections = await replaySources(root, server, player, window);
		const file = join("replays", `${player}.mcpr`);

		if (connections.length > 0) await mkdir(join(runDir, "replays"), { recursive: true });

		for (const [index, sources] of connections.entries()) {
			if ((await cutReplay(sources, window, join(runDir, file))) === undefined) continue;

			const replay = { file, bytes: (await stat(join(runDir, file))).size, sources };
			const leftOut = connections.slice(index + 1).flat();

			if (leftOut.length === 0) return replay;

			console.error(`${player} reconnected in the run: its replay ends at the first connection's end and leaves out ${leftOut.join(", ")}`);

			return { ...replay, left_out: leftOut };
		}

		return undefined;
	}).pipe(Effect.catch((error) => Effect.as(Console.error(`replay of ${player} not cut: ${error.message}`), undefined)));
