import { closeSync, existsSync } from "node:fs";
import { join } from "node:path";
import { locks, openLock } from "@lamo/tools/flock";
import { idleDir, IDLE_FILES, markUsed } from "@lamo/tools/server-use";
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
 * A flock on the file `path` for the scope, exclusive unless `shared`; `name` says on stderr what a process that has to wait is waiting for. The wait never blocks the event loop, so
 * a signal still stops a waiting process. The kernel drops the lock when the process dies, so a crash leaves no stale lock; the file stays.
 */
export const fileLock = (path: string, name: string, shared = false): Effect.Effect<void, never, Scope.Scope> =>
	Effect.gen(function* () {
		const fd = yield* Effect.acquireRelease(
			Effect.sync(() => openLock(path)),
			(opened) => Effect.sync(() => closeSync(opened)),
		);

		if (locks(fd, shared)) return;
		yield* Effect.logWarning(`waiting for ${name}`);

		while (!locks(fd, shared)) yield* Effect.sleep(RETRY);
	});

/** The lock on a server's arena, so concurrent live runs queue up instead of rebuilding the same blocks under each other. */
export const arenaLock = (path: string): Effect.Effect<void, never, Scope.Scope> => fileLock(path, "arena");

/**
 * Keeps the idle check (tools/src/mc/idle.ts) off the server of `set` for the scope, and starts its stack when that check stopped it. The caller holds the server's arena lock: the check
 * needs both locks to stop a stack, so none stops after this.
 */
export const readyServer = (root: string, set: GameSet): Effect.Effect<void, StackNotStarted, Scope.Scope | ChildProcessSpawner.ChildProcessSpawner> =>
	Effect.gen(function* () {
		const dir = idleDir(root, { serverDir: set.serverDir, overSsh: set.serverSsh !== undefined });

		if (dir === undefined) return;

		yield* fileLock(join(dir, IDLE_FILES.runLock), "the idle check", true);
		yield* Effect.acquireRelease(
			Effect.sync(() => markUsed(dir)),
			() => Effect.sync(() => markUsed(dir)),
		);

		if (!existsSync(join(dir, IDLE_FILES.stopped))) return;

		yield* Effect.logInfo(`set ${set.name} was stopped because nobody used it; starting it`);
		yield* mcSh(root, set, "wake").pipe(Effect.mapError((error) => new StackNotStarted({ reason: `starting set ${set.name} (tools/mc.sh --set ${set.name} wake) failed: ${error.why}` })));
	});
