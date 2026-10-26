import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { dlopen, FFIType } from "bun:ffi";
import { Effect, type Scope } from "effect";

const LOCK_EX = 2;

const LOCK_NB = 4;

const libc = dlopen(process.platform === "darwin" ? "libc.dylib" : "libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });

/**
 * An exclusive flock on the set's arena for the scope, so concurrent live runs queue up instead of rebuilding the same blocks under each
 * other; the Python evaluator takes the same lock. The kernel drops it when the process dies, so a crashed run leaves no stale lock.
 */
export const arenaLock = (path: string): Effect.Effect<void, never, Scope.Scope> =>
	Effect.acquireRelease(
		Effect.gen(function* () {
			mkdirSync(dirname(path), { recursive: true });
			const fd = openSync(path, "a");

			if (libc.symbols.flock(fd, LOCK_EX | LOCK_NB) !== 0) {
				yield* Effect.logWarning("waiting for arena");
				libc.symbols.flock(fd, LOCK_EX);
			}

			return fd;
		}),
		(fd) => Effect.sync(() => closeSync(fd)),
	).pipe(Effect.asVoid);
