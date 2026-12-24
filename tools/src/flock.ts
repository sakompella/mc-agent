import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { dlopen, FFIType } from "bun:ffi";

const LOCK_SH = 1;

const LOCK_EX = 2;

const LOCK_NB = 4;

const libc = dlopen(process.platform === "darwin" ? "libc.dylib" : "libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });

/** Opens the lock file at `path`, made with its directory when missing. The kernel drops its lock when the descriptor closes, so a dead process leaves none. */
export const openLock = (path: string): number => {
	mkdirSync(dirname(path), { recursive: true });

	return openSync(path, "a");
};

/** Whether `fd` now holds a flock on its file, exclusive unless `shared`; false when another process holds one that excludes it. */
export const locks = (fd: number, shared = false): boolean => libc.symbols.flock(fd, (shared ? LOCK_SH : LOCK_EX) | LOCK_NB) === 0;

/** Takes an exclusive flock on every file of `paths` without waiting, or none of them: the path of the first one another process holds. */
export const lockAll = (paths: ReadonlyArray<string>): { readonly release: () => void } | { readonly heldElsewhere: string } => {
	const opened: Array<number> = [];

	const release = (): void => {
		for (const fd of opened.splice(0)) closeSync(fd);
	};

	for (const path of paths) {
		const fd = openLock(path);

		opened.push(fd);

		if (!locks(fd)) {
			release();

			return { heldElsewhere: path };
		}
	}

	return { release };
};
