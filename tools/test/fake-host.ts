import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** A script at `path` with `text`, made executable: the fake commands a host script's tests put on its PATH. */
export const executable = (path: string, text: string): void => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
	chmodSync(path, 0o755);
};

/** A fake command that appends its name and arguments to the file `$CALLS` names. */
export const RECORDING = '#!/bin/sh\necho "$(basename "$0") $*" >> "$CALLS"\n';

/** The variables a script under test runs with. */
export type Environment = Record<string, string>;

/** This process's environment without the set's settings, so a test's settings file is all a script reads. */
export const cleanEnvironment = (): Environment =>
	Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => (value === undefined || key.startsWith("MC_") || key === "LAMO_SET" ? [] : [[key, value]])));

export interface Ran {
	readonly code: number;
	readonly stdout: string;
	readonly stderr: string;
}

export const run = (command: ReadonlyArray<string>, env: Environment, cwd = process.cwd()): Ran => {
	const done = Bun.spawnSync([...command], { env, cwd, stdout: "pipe", stderr: "pipe" });

	return { code: done.exitCode, stdout: done.stdout.toString(), stderr: done.stderr.toString() };
};
