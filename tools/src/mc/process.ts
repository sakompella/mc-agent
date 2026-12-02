import { writeSync } from "node:fs";
import { constants } from "node:os";

/** The environment a child process runs with. */
export type Environment = Readonly<Record<string, string | undefined>>;

/** A failed step: the script ends with `code`, after `message` on stderr when there is one, as `set -e` ends a shell script on a failed command. */
export class Exit extends Error {
	constructor(
		readonly code: number,
		message = "",
	) {
		super(message);
	}
}

export const out = (text: string): void => void writeSync(1, text);

export const outBytes = (bytes: Uint8Array): void => void writeSync(1, bytes);

export const err = (text: string): void => void writeSync(2, text);

/** The words of a command line kept in a setting (MC_SERVER_SSH, MC_CLIENT_SSH), split on blanks as the shell splits an unquoted variable. */
export const words = (line: string): ReadonlyArray<string> => line.split(/\s+/).filter((word) => word !== "");

/** What a child reads: nothing, this process's stdin, the given bytes, a file, or another child's output. */
export type Input = "ignore" | "inherit" | Uint8Array | Blob | ReadableStream<Uint8Array>;

export interface Spawn {
	readonly env: Environment;
	readonly cwd?: string;
	readonly stdin?: Input;
	/** "pipe" keeps the output for the result. */
	readonly stdout?: "inherit" | "ignore" | "pipe";
	readonly stderr?: "inherit" | "ignore";
}

export interface Ran {
	readonly code: number;
	readonly stdout: string;
}

const NOT_FOUND = 127;

const codeOf = (exitCode: number | null, signal: NodeJS.Signals | number | null): number => {
	if (exitCode !== null || signal === null) return exitCode ?? 0;

	// SAFETY: Bun names a signal by its key in os.constants.signals.
	const number = Number.isInteger(signal) ? Number(signal) : constants.signals[String(signal) as NodeJS.Signals];

	return 128 + number;
};

const started = (argv: ReadonlyArray<string>, spawn: Spawn): Bun.Subprocess<Input, "inherit" | "ignore" | "pipe", "inherit" | "ignore"> | undefined => {
	try {
		return Bun.spawn([...argv], { env: { ...spawn.env }, cwd: spawn.cwd, stdin: spawn.stdin ?? "inherit", stdout: spawn.stdout ?? "inherit", stderr: spawn.stderr ?? "inherit" });
	} catch {
		err(`${argv[0] ?? ""}: command not found\n`);

		return undefined;
	}
};

/** Runs `argv` to its end. Its stdout is in the result when `spawn.stdout` is "pipe"; a command that cannot start exits 127, as in the shell. */
export const run = async (argv: ReadonlyArray<string>, spawn: Spawn): Promise<Ran> => {
	const child = started(argv, spawn);

	if (child === undefined) return { code: NOT_FOUND, stdout: "" };

	const stdout = child.stdout instanceof ReadableStream ? new Response(child.stdout).text() : Promise.resolve("");
	const [text] = await Promise.all([stdout, child.exited]);

	return { code: codeOf(child.exitCode, child.signalCode), stdout: text };
};

/** The command's stdout; a nonzero exit ends the script with its code. */
export const must = async (argv: ReadonlyArray<string>, spawn: Spawn): Promise<string> => {
	const ran = await run(argv, { ...spawn, stdout: spawn.stdout ?? "pipe" });

	if (ran.code !== 0) throw new Exit(ran.code);

	return ran.stdout;
};

/** Output as a shell's `$(...)` has it: without its trailing newlines. */
export const chomp = (text: string): string => text.replace(/\n+$/, "");

/** `left | right` with pipefail: the right side reads the left's stdout, and the first nonzero code of the two ends the script. */
export const pipe = async (left: ReadonlyArray<string>, right: ReadonlyArray<string>, spawn: Spawn): Promise<void> => {
	const source = started(left, { ...spawn, stdout: "pipe" });

	if (source === undefined || !(source.stdout instanceof ReadableStream)) throw new Exit(NOT_FOUND);

	const sink = await run(right, { ...spawn, stdin: source.stdout });

	await source.exited;

	const code = codeOf(source.exitCode, source.signalCode) || sink.code;

	if (code !== 0) throw new Exit(code);
};

const FORWARDED = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** Runs `argv` in the foreground in place of this program, as `exec` does: it gets the signals this process gets, and its exit code is this program's. */
export const foreground = async (argv: ReadonlyArray<string>, env: Environment): Promise<number> => {
	const child = started(argv, { env });

	if (child === undefined) return NOT_FOUND;

	const forward = (signal: NodeJS.Signals): void => void child.kill(signal);

	for (const signal of FORWARDED) process.on(signal, forward);

	await child.exited;

	for (const signal of FORWARDED) process.off(signal, forward);

	return codeOf(child.exitCode, child.signalCode);
};

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** Tries `check` once a second, `limit` times in all. False after the last try, with a line on stderr saying what did not happen. */
export const waitFor = async (limit: number, what: string, check: () => Promise<boolean>): Promise<boolean> => {
	for (let tries = 0; tries < limit; tries += 1) {
		if (await check()) return true;

		await sleep(1000);
	}

	err(`timed out waiting for ${what}\n`);

	return false;
};
