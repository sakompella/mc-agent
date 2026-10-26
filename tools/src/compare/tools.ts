import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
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
	readonly tree: Readonly<Record<string, string>>;
}

export interface Difference {
	readonly case: string;
	readonly field: string;
	readonly python: string;
	readonly typescript: string;
}

const tree = (root: string): Readonly<Record<string, string>> =>
	Object.fromEntries(
		readdirSync(root, { recursive: true, withFileTypes: true }).flatMap((entry) => {
			const path = join(entry.parentPath, entry.name);

			return entry.isFile() ? [[path.slice(root.length + 1), `${(statSync(path).mode & 0o777).toString(8)} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`]] : [];
		}),
	);

/** `command` in `cwd` with `LAMO_SET` as `set` (or unset), its words and the checkout's path made `<dir>` in what it printed. */
const run = (command: ReadonlyArray<string>, cwd: string, set: string | undefined, scratch: string): Effect.Effect<Outcome> =>
	Effect.promise(async () => {
		const { LAMO_SET: _inherited, ...rest } = process.env;
		const child = Bun.spawn([...command], { cwd, env: set === undefined ? rest : { ...rest, LAMO_SET: set }, stdout: "pipe", stderr: "pipe" });
		const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
		const neutral = (text: string): string => text.replaceAll(scratch, "<dir>");

		return { exit, stdout: neutral(stdout), stderr: neutral(stderr), tree: tree(scratch) };
	});

/** Two runs that both failed agree when they exit alike: a traceback and an Effect cause share no text. */
const compareOutcomes = (name: string, python: Outcome, typescript: Outcome): ReadonlyArray<Difference> =>
	(python.exit !== 0 && typescript.exit !== 0 ? (["exit"] as const) : (["exit", "stdout", "stderr", "tree"] as const)).flatMap((field) => {
		const [was, is] = [JSON.stringify(python[field]), JSON.stringify(typescript[field])];

		return was === is ? [] : [{ case: name, field, python: was, typescript: is }];
	});

const setNames = (root: string): ReadonlyArray<string | undefined> => [undefined, ...(existsSync(join(root, "run", "sets")) ? readdirSync(join(root, "run", "sets"), { withFileTypes: true }) : []).flatMap((entry) => (entry.name.endsWith(".env") ? [entry.name.slice(0, -4)] : []))];

/** Runs `setup_server.py` and `setup-server.ts` twice each on copies of the checkout's `server/`, for the default set and each set file: exit, printed line and written tree must match, the second run included. */
const setupServer = (root: string, set: string | undefined) =>
	Effect.gen(function* () {
		const scratch = mkdtempSync(join(tmpdir(), "compare-tools-"));
		const outcomes: Array<readonly [Outcome, Outcome]> = [];

		for (const runName of [1, 2]) {
			const copies = [join(scratch, "python"), join(scratch, "typescript")] as const;

			if (runName === 1) for (const copy of copies) cpSync(join(root, "server"), copy, { recursive: true, filter: (path) => !path.includes("__pycache__") });

			outcomes.push([yield* run(["python3", join(root, "server", "setup_server.py"), copies[0]], root, set, copies[0]), yield* run(["bun", join(root, "tools", "src", "setup-server.ts"), copies[1]], root, set, copies[1])]);
		}

		rmSync(scratch, { recursive: true, force: true });

		return outcomes.flatMap(([python, typescript], index) => compareOutcomes(`setup-server ${set ?? "default"} run ${index + 1}`, python, typescript));
	});

/** A tool that only reads and prints: the same exit code and output from both. */
const printing = (name: string, python: ReadonlyArray<string>, typescript: ReadonlyArray<string>, root: string, set: string | undefined) =>
	Effect.gen(function* () {
		const [old, now] = [yield* run(python, root, set, root), yield* run(typescript, root, set, root)];

		return compareOutcomes(`${name} ${set ?? "default"}`, { ...old, tree: {} }, { ...now, tree: {} });
	});

/** Where the Python host tools and their TypeScript ports (in the same checkout's `tools/src`) differ on the checkout at `root`. */
export const compareTools = (root: string) =>
	Effect.gen(function* () {
		const found: Array<Difference> = [];

		for (const set of setNames(root)) {
			found.push(...(yield* setupServer(root, set)));
			found.push(...(yield* printing("check-mods", ["python3", join(root, "client", "check_mods.py")], ["bun", join(root, "tools", "src", "check-mods.ts")], root, set)));
			found.push(...(yield* printing("make-launch-cmd", ["python3", join(root, "client", "make_launch_cmd.py")], ["bun", join(root, "tools", "src", "make-launch-cmd.ts")], root, set)));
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
