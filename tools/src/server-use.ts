import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Where this checkout keeps the arena lock of a server, whichever sets play on it. */
export const serverRunDir = (root: string, server: { readonly serverHost: string; readonly serverPort: number }): string => join(root, "run", "servers", `${server.serverHost}-${server.serverPort}`);

/** Held by a run from its arena backup to its record (`liveeval/src/arena-lock.ts`). */
export const ARENA_LOCK = "arena.lock";

/**
 * Where a server keeps when it was used and whether the idle check stopped it: beside the server, so every checkout of the host finds the same. Undefined for a server on another
 * host, which this one neither stops nor starts for want of use.
 */
export const idleDir = (root: string, server: { readonly serverDir?: string | undefined; readonly overSsh: boolean }): string | undefined => {
	const home = server.serverDir ?? root;

	return server.overSsh || !existsSync(home) ? undefined : join(home, "run", "idle");
};

/** The files of a server's `idleDir`. */
export const IDLE_FILES = {
	/** Held shared by every run on the server, from any checkout, and exclusively by the idle check. */
	runLock: "run.lock",
	/** Held while tools/mc.sh starts the stack after an idle stop, and by the idle check. */
	stackLock: "stack.lock",
	/** Its modification time is when the server was last known to be in use. */
	lastUsed: "last-used",
	/** Its modification time is that of the last idle check. */
	lastCheck: "last-check",
	/** There while the stack is down because the idle check stopped it; `mc.sh wake` starts what it names. */
	stopped: "stopped.json",
	/** One line per idle stop and per start after one. */
	log: "log.jsonl",
} as const;

export const touch = (dir: string, file: string): void => {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, file), `${new Date().toISOString()}\n`);
};

/** Notes that the server of `dir` is in use now, so the idle check counts from here. */
export const markUsed = (dir: string): void => touch(dir, IDLE_FILES.lastUsed);

/** The modification time of a file in ms, undefined when it does not exist. */
export const changedAt = (path: string): number | undefined => (existsSync(path) ? statSync(path).mtimeMs : undefined);
