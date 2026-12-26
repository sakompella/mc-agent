import type { GameSet } from "@lamo/tools/site";
import { Data, Effect, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** The end of what the command said, enough to tell why it failed. */
const TAIL_CHARS = 300;

export class McShFailed extends Data.TaggedError("McShFailed")<{ readonly why: string }> {}

/** Runs `tools/mc.sh --set NAME VERB` of the checkout at `root` to its end. */
export const mcSh = (root: string, set: GameSet, verb: string): Effect.Effect<void, McShFailed, ChildProcessSpawner.ChildProcessSpawner> =>
	Effect.scoped(
		Effect.gen(function* () {
			const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
			const handle = yield* spawner.spawn(ChildProcess.make("bash", [`${root}/tools/mc.sh`, "--set", set.name, verb], { cwd: root, stdin: "ignore" }));

			const [stdout, stderr, exitCode] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode], {
				concurrency: "unbounded",
			});

			if (exitCode !== 0) return yield* new McShFailed({ why: `exit ${exitCode}: ${(stderr.trim() || stdout.trim()).slice(-TAIL_CHARS)}` });
		}),
	).pipe(Effect.mapError((error) => (error instanceof McShFailed ? error : new McShFailed({ why: error.message }))));
