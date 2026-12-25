import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { dlopen, FFIType } from "bun:ffi";
import { Effect, type Scope } from "effect";

const LOCK_EX = 2;

const LOCK_NB = 4;

/** How often a waiting process tries the lock again. */
const RETRY = "200 millis";

const libc = dlopen(process.platform === "darwin" ? "libc.dylib" : "libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });

const locked = (fd: number): boolean => libc.symbols.flock(fd, LOCK_EX | LOCK_NB) === 0;

/**
 * An exclusive flock on the file `path` for the scope; `name` says on stderr what a process that has to wait is waiting for. The wait never blocks the event loop, so a signal
 * still stops a waiting process. The kernel drops the lock when the process dies, so a crash leaves no stale lock; the file stays.
 */
export const fileLock = (path: string, name: string): Effect.Effect<void, never, Scope.Scope> =>
	Effect.gen(function* () {
		const fd = yield* Effect.acquireRelease(
			Effect.sync(() => {
				mkdirSync(dirname(path), { recursive: true });

				return openSync(path, "a");
			}),
			(opened) => Effect.sync(() => closeSync(opened)),
		);

		if (locked(fd)) return;
		yield* Effect.logWarning(`waiting for ${name}`);

		while (!locked(fd)) yield* Effect.sleep(RETRY);
	});

/** The lock on a server's arena, so concurrent live runs queue up instead of rebuilding the same blocks under each other. */
export const arenaLock = (path: string): Effect.Effect<void, never, Scope.Scope> => fileLock(path, "arena");
