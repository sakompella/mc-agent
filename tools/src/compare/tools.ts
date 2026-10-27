import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect } from "effect";

const TOOLS = resolve(dirname(import.meta.path), "..", "..");

/** What one run of a tool left: how it ended, what it printed and the files it wrote, by path to mode and sha256. */
export interface Outcome {
	readonly exit: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly written: Readonly<Record<string, string>>;
}

export interface Difference {
	readonly case: string;
	readonly field: string;
	readonly python: string;
	readonly typescript: string;
}

/** A checkout the tools run in: only what they read or write is in it, so nothing of the real checkout is written and nothing else is read. */
interface Scratch {
	readonly root: string;
}

const tracked = (root: string, ...paths: ReadonlyArray<string>): ReadonlyArray<string> =>
	Bun.spawnSync(["git", "ls-files", "-z", "--", ...paths], { cwd: root })
		.stdout.toString()
		.split("\0")
		.filter((path) => path !== "");

/** A scratch checkout of `root`: the tracked files of `server`, `client` and `tools`, `run` and every other directory of `client` (instances, launcher files) linked, and the dependencies of `tools`. */
const scratchOf = (root: string): Scratch => {
	const scratch = mkdtempSync(join(tmpdir(), "compare-tools-"));

	for (const path of tracked(root, "server", "client", "tools")) {
		mkdirSync(dirname(join(scratch, path)), { recursive: true });
		cpSync(join(root, path), join(scratch, path));
	}

	if (existsSync(join(root, "run"))) symlinkSync(join(root, "run"), join(scratch, "run"));

	for (const entry of existsSync(join(root, "client")) ? readdirSync(join(root, "client"), { withFileTypes: true }) : []) {
		if (entry.isDirectory() && !existsSync(join(scratch, "client", entry.name))) symlinkSync(join(root, "client", entry.name), join(scratch, "client", entry.name));
	}

	for (const modules of ["node_modules", join("tools", "node_modules")]) if (existsSync(join(root, modules))) symlinkSync(join(root, modules), join(scratch, modules));

	return { root: scratch };
};

const filesUnder = (root: string, path: string): ReadonlyArray<string> =>
	!existsSync(join(root, path))
		? []
		: statSync(join(root, path)).isDirectory()
			? readdirSync(join(root, path), { recursive: true, withFileTypes: true }).flatMap((entry) => (entry.isFile() ? [join(entry.parentPath, entry.name).slice(root.length + 1)] : []))
			: [path];

/** The mode and sha256 of each file at or below `paths` (relative to `root`), by path. Where a file names `root` itself, as a command line does, that is `<dir>`: the two tools run in different scratch roots. */
const digest = (root: string, paths: ReadonlyArray<string>): Readonly<Record<string, string>> =>
	Object.fromEntries(
		paths
			.flatMap((path) => filesUnder(root, path))
			.map((file) => [
				file,
				`${(statSync(join(root, file)).mode & 0o777).toString(8)} ${createHash("sha256")
					.update(readFileSync(join(root, file)).toString("latin1").replaceAll(root, "<dir>"))
					.digest("hex")}`,
			]),
	);

/** `command` in `scratch` with `LAMO_SET` as `set` (or unset); the scratch path is `<dir>` in what it printed, and `written` names the files or directories to hash afterwards. */
const run = (command: ReadonlyArray<string>, scratch: Scratch, set: string | undefined, written: ReadonlyArray<string>): Effect.Effect<Outcome> =>
	Effect.promise(async () => {
		const { LAMO_SET: _inherited, ...rest } = process.env;
		const child = Bun.spawn([...command], { cwd: scratch.root, env: set === undefined ? rest : { ...rest, LAMO_SET: set }, stdout: "pipe", stderr: "pipe" });
		const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
		const neutral = (text: string): string => text.replaceAll(scratch.root, "<dir>");

		return { exit, stdout: neutral(stdout), stderr: neutral(stderr), written: digest(scratch.root, written) };
	});

/** Two runs that both failed agree when they exit alike: a traceback and an Effect cause share no text. */
const compareOutcomes = (name: string, python: Outcome, typescript: Outcome): ReadonlyArray<Difference> =>
	(python.exit !== 0 && typescript.exit !== 0 ? (["exit"] as const) : (["exit", "stdout", "stderr", "written"] as const)).flatMap((field) => {
		const [was, is] = [JSON.stringify(python[field]), JSON.stringify(typescript[field])];

		return was === is ? [] : [{ case: name, field, python: was, typescript: is }];
	});

const setNames = (root: string): ReadonlyArray<string | undefined> => [
	undefined,
	...(existsSync(join(root, "run", "sets")) ? readdirSync(join(root, "run", "sets"), { withFileTypes: true }) : []).flatMap((entry) => (entry.name.endsWith(".env") ? [entry.name.slice(0, -4)] : [])),
];

/** Both tools on their own scratch checkouts, each `times` times in a row (a second run has to find everything done). */
const paired = (
	name: string,
	root: string,
	set: string | undefined,
	python: (scratch: Scratch) => ReadonlyArray<string>,
	typescript: (scratch: Scratch) => ReadonlyArray<string>,
	written: ReadonlyArray<string>,
	times: number,
) =>
	Effect.gen(function* () {
		const [old, now] = [scratchOf(root), scratchOf(root)];
		const found: Array<Difference> = [];

		for (let time = 1; time <= times; time += 1) {
			const outcomes = [yield* run(python(old), old, set, written), yield* run(typescript(now), now, set, written)] as const;

			found.push(...compareOutcomes(`${name} ${set ?? "default"}${times > 1 ? ` run ${time}` : ""}`, outcomes[0], outcomes[1]));
		}

		for (const scratch of [old, now]) rmSync(scratch.root, { recursive: true, force: true });

		return found;
	});

/** Where the Python host tools and their TypeScript ports (in the same checkout's `tools/src`) differ on the checkout at `root`, for the default set and each set file or the given `sets`. Each tool runs in a scratch checkout, so the real one is only read:
 * - `setup-server`, twice: exit, the line printed and every file of the scratch `server/`.
 * - `check-mods`: exit and output.
 * - `make-launch-cmd` without an instance (it writes `client/launch_cmd.txt`: exit, output and that file), and with each instance of `client/` the checkout holds (the selected server's command line). */
export const compareTools = (root: string, sets: ReadonlyArray<string | undefined> = setNames(root)) =>
	Effect.gen(function* () {
		const found: Array<Difference> = [];
		const instances = ["sodium-min", "human"].filter((name) => existsSync(join(root, "client", name)));

		const python =
			(script: string, ...args: ReadonlyArray<string>) =>
			(scratch: Scratch) => ["python3", join(scratch.root, script), ...args];

		const typescript =
			(script: string, ...args: ReadonlyArray<string>) =>
			(scratch: Scratch) => ["bun", join(scratch.root, "tools", "src", script), ...args];

		for (const set of sets) {
			found.push(
				...(yield* paired(
					"setup-server",
					root,
					set,
					(scratch) => ["python3", join(scratch.root, "server", "setup_server.py"), join(scratch.root, "server")],
					(scratch) => ["bun", join(scratch.root, "tools", "src", "setup-server.ts"), join(scratch.root, "server")],
					["server"],
					2,
				)),
			);
			found.push(...(yield* paired("check-mods", root, set, python("client/check_mods.py"), typescript("check-mods.ts"), [], 1)));
			found.push(...(yield* paired("make-launch-cmd", root, set, python("client/make_launch_cmd.py"), typescript("make-launch-cmd.ts"), ["client/launch_cmd.txt"], 1)));

			for (const instance of instances)
				found.push(...(yield* paired(`make-launch-cmd ${instance}`, root, set, python("client/make_launch_cmd.py", instance), typescript("make-launch-cmd.ts", instance), [], 1)));
		}

		return found;
	});

if (import.meta.main) {
	const roots = process.argv.slice(2);
	const checked = roots.length > 0 ? roots.map((root) => resolve(root)) : [resolve(TOOLS, "..")];

	Effect.gen(function* () {
		let total = 0;

		for (const root of checked) {
			const differences = yield* compareTools(root);

			total += differences.length;
			yield* Console.log(`${root}: ${differences.length === 0 ? "same" : `${differences.length} differences`}`);

			for (const difference of differences) yield* Console.log(`  ${difference.case} ${difference.field}:\n    python ${difference.python}\n    typescript ${difference.typescript}`);
		}

		if (total > 0) process.exitCode = 1;
	}).pipe(Effect.provide(BunServices.layer), BunRuntime.runMain);
}
