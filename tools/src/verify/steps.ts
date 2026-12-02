import { accessSync, closeSync, constants, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { Subprocess } from "bun";

/** Where a step's command runs: its directory and environment, the checkout root and this process's environment by default. */
export type RunOptions = { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv };

/** The commands of one step, their output going to the step's log. */
export interface StepIo {
	/** Runs `argv`; true when it exits 0. */
	run(argv: readonly string[], options?: RunOptions): Promise<boolean>;
	/** Runs `argv` for its trimmed standard output, none when it fails. */
	read(argv: readonly string[]): Promise<string | undefined>;
}

export type StepBody = (io: StepIo) => Promise<boolean>;

/** The sequence of checks: each prints one line, `pass`, `fail` or `skip`, with its name, and a failed step its output. */
export interface Steps {
	step(name: string, body: StepBody): Promise<void>;
	/** A step that runs `tool`, found in the checkout's `node_modules`, on PATH or in the Nix dev shell, with `args`. */
	tool(name: string, tool: string, args: readonly string[]): Promise<void>;
	skip(name: string, reason: string): void;
}

const executable = (path: string): boolean => {
	try {
		accessSync(path, constants.X_OK);

		return true;
	} catch {
		return false;
	}
};

/** The path of `tool` for the checkout at `root`: its `node_modules/.bin`, then PATH, then the checkout's Nix dev shell. */
export const findTool = async (root: string, tool: string): Promise<string | undefined> => {
	const local = join(root, "node_modules", ".bin", tool);

	if (executable(local)) return local;
	const onPath = Bun.which(tool);

	if (onPath !== null) return onPath;

	if (Bun.which("nix") === null) return undefined;
	const shell = Bun.spawn(["nix", "develop", root, "-c", "bash", "-c", 'command -v "$1"', "bash", tool], { stdout: "pipe", stderr: "ignore" });
	const found = (await new Response(shell.stdout).text()).trim();

	return (await shell.exited) === 0 && found !== "" ? found : undefined;
};

const seconds = (started: number): string => {
	const tenths = Math.floor((performance.now() - started) / 100);

	return `${Math.floor(tenths / 10)}.${tenths % 10}s`;
};

export const line = (status: string, name: string, rest: string): void => console.log(`${status} ${name.padEnd(26)} ${rest}`);

/** Runs steps in the checkout at `root`, logging each to `log`, a scratch file. In `staged` mode a missing tool skips its step; otherwise it fails it. */
export class Runner implements Steps {
	failed = false;

	private child: Subprocess | undefined;

	private readonly tools = new Map<string, Promise<string | undefined>>();

	constructor(
		private readonly root: string,
		private readonly log: string,
		private readonly staged: boolean,
	) {}

	async step(name: string, body: StepBody): Promise<void> {
		const started = performance.now();
		const fd = openSync(this.log, "w");
		let ok: boolean;

		try {
			ok = await body(this.io(fd));
		} catch (error) {
			writeSync(fd, `${error instanceof Error ? error.message : String(error)}\n`);
			ok = false;
		} finally {
			closeSync(fd);
		}

		line(ok ? "pass" : "fail", name, seconds(started));

		if (!ok) {
			this.failed = true;
			process.stdout.write(readFileSync(this.log));
		}
	}

	async tool(name: string, tool: string, args: readonly string[]): Promise<void> {
		const cached = this.tools.get(tool) ?? findTool(this.root, tool);

		this.tools.set(tool, cached);
		const path = await cached;

		if (path !== undefined) return this.step(name, (io) => io.run([path, ...args]));
		line(this.staged ? "skip" : "fail", name, `${tool} unavailable`);
		this.failed ||= !this.staged;
	}

	skip(name: string, reason: string): void {
		line("skip", name, reason);
	}

	/** Stops the command running now, when the run itself is stopped. */
	kill(signal: NodeJS.Signals): void {
		this.child?.kill(signal);
	}

	private io(fd: number): StepIo {
		return {
			run: async (argv, options = {}) => {
				this.child = Bun.spawn([...argv], { cwd: options.cwd ?? this.root, env: options.env ?? process.env, stdin: "inherit", stdout: fd, stderr: fd });

				return (await this.child.exited) === 0;
			},
			read: async (argv) => {
				const child = Bun.spawn([...argv], { cwd: this.root, stdin: "inherit", stdout: "pipe", stderr: fd });

				this.child = child;
				const out = await new Response(child.stdout).text();

				return (await child.exited) === 0 ? out.trim() : undefined;
			},
		};
	}
}
