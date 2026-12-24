import { closeSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { locks, openLock } from "@lamo/tools/flock";
import { markUsed, SERVER_FILES } from "@lamo/tools/server-use";
import type { GameSet } from "@lamo/tools/site";
import { Effect, Schema, type Scope } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { mcSh } from "./mc-sh.ts";

/** How often a waiting process tries the lock again. */
const RETRY = "200 millis";

/** The set's stack was down because nobody used it, and did not come up again. */
export class StackNotStarted extends Schema.TaggedError<StackNotStarted>()("StackNotStarted", { reason: Schema.String }) {
	override get message(): string {
		return this.reason;
	}
}

/**
 * An exclusive flock on the file `path` for the scope; `name` says on stderr what a process that has to wait is waiting for. The wait never blocks the event loop, so a signal
 * still stops a waiting process. The kernel drops the lock when the process dies, so a crash leaves no stale lock; the file stays.
 */
export const fileLock = (path: string, name: string): Effect.Effect<void, never, Scope.Scope> =>
	Effect.gen(function* () {
		const fd = yield* Effect.acquireRelease(
			Effect.sync(() => openLock(path)),
			(opened) => Effect.sync(() => closeSync(opened)),
		);

		if (locks(fd)) return;
		yield* Effect.logWarning(`waiting for ${name}`);

		while (!locks(fd)) yield* Effect.sleep(RETRY);
	});

/** The lock on a server's arena, so concurrent live runs queue up instead of rebuilding the same blocks under each other. */
export const arenaLock = (path: string): Effect.Effect<void, never, Scope.Scope> => fileLock(path, "arena");

/**
 * Notes, for the scope, that the server whose arena lock `path` the caller holds is in use (tools/src/mc/idle.ts), and starts the stack of `set` when the idle check stopped it. The
 * idle check holds the lock while it stops a stack, so none stops after this.
 */
export const readyServer = (root: string, set: GameSet, path: string): Effect.Effect<void, StackNotStarted, Scope.Scope | ChildProcessSpawner.ChildProcessSpawner> =>
	Effect.gen(function* () {
		yield* Effect.acquireRelease(
			Effect.sync(() => markUsed(dirname(path))),
			() => Effect.sync(() => markUsed(dirname(path))),
		);

		if (!existsSync(join(dirname(path), SERVER_FILES.stopped))) return;

		yield* Effect.logInfo(`set ${set.name} was stopped because nobody used it; starting it`);
		yield* mcSh(root, set, "wake").pipe(Effect.mapError((error) => new StackNotStarted({ reason: `starting set ${set.name} (tools/mc.sh --set ${set.name} wake) failed: ${error.why}` })));
	});
