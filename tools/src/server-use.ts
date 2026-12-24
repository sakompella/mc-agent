import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Where this checkout keeps what it knows of one Paper server, whichever sets play on it: its locks, when it was last used and its idle stops. */
export const serverRunDir = (root: string, server: { readonly serverHost: string; readonly serverPort: number }): string => join(root, "run", "servers", `${server.serverHost}-${server.serverPort}`);

/** The files of a server's `serverRunDir`. */
export const SERVER_FILES = {
	/** Held by a run from its arena backup to its record (`liveeval/src/arena-lock.ts`). */
	arenaLock: "arena.lock",
	/** Held while tools/mc.sh starts the stack after an idle stop, and by the idle check. */
	stackLock: "stack.lock",
	/** Its modification time is when the server was last known to be in use. */
	lastUsed: "last-used",
	/** Its modification time is that of the last idle check. */
	lastCheck: "last-check",
	/** There while the stack is down because the idle check stopped it; `mc.sh wake` starts what it names. */
	stopped: "idle-stopped.json",
	/** One line per idle stop and per start after one. */
	log: "idle-stops.jsonl",
} as const;

export const touch = (dir: string, file: string): void => {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, file), `${new Date().toISOString()}\n`);
};

/** Notes that the server of `dir` is in use now, so the idle check counts from here. */
export const markUsed = (dir: string): void => touch(dir, SERVER_FILES.lastUsed);

/** The modification time of a file in ms, undefined when it does not exist. */
export const changedAt = (path: string): number | undefined => (existsSync(path) ? statSync(path).mtimeMs : undefined);
