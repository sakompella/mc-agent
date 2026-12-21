// bun tools/src/lamo.ts verify [BASE]: the merge gate, checks and tests over every file changed since BASE (default origin/main), on a clean working tree.
// bun tools/src/lamo.ts verify --staged: the pre-commit checks over the staged contents, no tests.
// A changed path, deleted ones too, selects its package's type check, tests and build, and those of every package whose TypeScript imports it
// (tools/src/test-packages.ts); only files still there go to the file linters.
import { lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { importingPackages, indexImports } from "./test-packages.ts";
import { gradleSteps, testSteps, trainingStep } from "./verify/gate.ts";
import { type Selection, select, workspaces } from "./verify/select.ts";
import { Runner, type Steps } from "./verify/steps.ts";

const USAGE = "usage: tools/verify.sh [BASE | --staged]";

const git = (root: string, args: readonly string[], stdin?: Uint8Array): Buffer => {
	const ran = Bun.spawnSync(["git", ...args], { cwd: root, stdin: stdin ?? "ignore", stderr: "pipe" });

	if (ran.exitCode !== 0) throw new Error(`git ${args.join(" ")} exited ${ran.exitCode}: ${ran.stderr.toString().trim()}`);

	return ran.stdout;
};

const paths = (out: Buffer): string[] =>
	out
		.toString()
		.split("\0")
		.filter((path) => path !== "");

/** What a run compares: the index with HEAD (`--staged`), or the working tree with the merge base of BASE and HEAD. */
type Mode = { readonly staged: boolean; readonly diff: readonly string[]; readonly base: readonly string[] };

const mode = (root: string, args: readonly string[]): Mode => {
	if (args[0] === "--staged") return { staged: true, diff: ["--cached"], base: [] };

	if (git(root, ["status", "--porcelain", "--untracked-files=no"]).length > 0) throw new Error("commit or stash the working tree changes first");

	return {
		staged: false,
		diff: [],
		base: [
			git(root, ["merge-base", args[0] ?? "origin/main", "HEAD"])
				.toString()
				.trim(),
		],
	};
};

/**
 * This run's scratch directory, in `.verify/` inside the checkout, so tools that resolve packages from a file's directory upward find the checkout's
 * `node_modules`. `.verify` must not be a symlink to somewhere else.
 */
const scratchDir = (root: string): string => {
	const dir = join(root, ".verify");

	if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${dir} is a symlink; remove it`);
	mkdirSync(dir, { recursive: true });

	return mkdtempSync(join(dir, "run."));
};

/** Copies the staged contents of `files` and the lint configs to `dir`, so the linters see what the commit holds. */
const checkoutStaged = (root: string, files: readonly string[], dir: string): void => {
	const configs = git(root, ["ls-files", "-z", "--", ".oxlintrc.json", ".oxfmtrc.json", ".editorconfig", "tools/oxlint"]);

	git(root, ["checkout-index", "-f", "-z", "--stdin", `--prefix=${dir}/`], Buffer.concat([Buffer.from(files.map((file) => `${file}\0`).join("")), configs]));
};

/** The file checks and type checks. `contents` holds the files the linters read: the checkout, or a copy of the staged files. */
const checks = async (steps: Steps, run: Mode, selection: Selection, contents: string): Promise<void> => {
	const at = (files: readonly string[]): string[] => files.map((file) => join(contents, file));

	await steps.step("whitespace", (io) => io.run(["git", "diff", ...run.diff, "--check", ...run.base]));

	if (selection.ts.length > 0) {
		await steps.tool("oxlint", "oxlint", ["-c", join(contents, ".oxlintrc.json"), ...at(selection.ts)]);
		await steps.tool("oxfmt", "oxfmt", ["--check", "--no-error-on-unmatched-pattern", "-c", join(contents, ".oxfmtrc.json"), ...at(selection.ts)]);
	}

	if (selection.kotlin.length > 0) await steps.tool("ktfmt", "ktfmt", ["--kotlinlang-style", "--enable-editorconfig", "--dry-run", "--set-exit-if-changed", ...at(selection.kotlin)]);

	for (const name of selection.packages) await steps.tool(`typecheck ${name}`, "bun", ["run", "--cwd", name, "check"]);

	if (selection.shell.length > 0) await steps.tool("shellcheck", "shellcheck", ["--severity=warning", ...at(selection.shell)]);
};

/** Chooses the checks for the paths `run` changed, with the packages whose TypeScript in the index imports one of them. */
const choose = (root: string, run: Mode): Selection => {
	const changed = (filter: readonly string[]): string[] => paths(git(root, ["diff", ...run.diff, "--name-only", "--no-renames", "-z", ...filter, ...run.base]));
	const all = changed([]);
	const chosen = select(all, changed(["--diff-filter=d"]), run.staged, workspaces(root));

	// Only a package's own files can be imported, so a change in none of them imports into none.
	if (chosen.packages.size > 0) for (const name of importingPackages(indexImports(root), all)) chosen.packages.add(name);

	return {
		...chosen,
		packages: new Set([...chosen.packages].sort()),
		gradle: new Set([...chosen.gradle].sort()),
		ts: chosen.allTs ? paths(git(root, ["ls-files", "-z", "--", "*.ts", "*.tsx"])) : chosen.ts,
	};
};

const SIGNALS = new Map<NodeJS.Signals, number>([
	["SIGINT", 130],
	["SIGTERM", 143],
	["SIGHUP", 129],
]);

/** Runs the checks of `args` (`--staged`, or the merge gate's BASE) in the checkout that holds the working directory, on `platform`; the exit status. */
export const verify = async (args: readonly string[], platform: NodeJS.Platform): Promise<number> => {
	if (args.length > 1 || (args[0]?.startsWith("-") === true && args[0] !== "--staged")) {
		console.error(USAGE);

		return 2;
	}

	const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).toString().trim();
	const run = mode(root, args);
	const selection = choose(root, run);
	const scratch = scratchDir(root);
	const steps = new Runner(root, join(scratch, "log"), run.staged);

	const stop = (signal: NodeJS.Signals): void => {
		steps.kill(signal);
		rmSync(scratch, { recursive: true, force: true });
		process.exit(SIGNALS.get(signal));
	};

	for (const signal of SIGNALS.keys()) process.on(signal, stop);

	try {
		const linted = [...selection.ts, ...selection.kotlin, ...selection.shell];
		const contents = run.staged && linted.length > 0 ? join(scratch, "staged") : root;

		if (contents !== root) checkoutStaged(root, linted, contents);
		await checks(steps, run, selection, contents);

		if (!run.staged) {
			await testSteps(steps, root, [...selection.packages], platform, scratch);

			if (selection.training) await trainingStep(steps, root);
			await gradleSteps(steps, root, [...selection.gradle]);
		}
	} finally {
		for (const signal of SIGNALS.keys()) process.off(signal, stop);
		rmSync(scratch, { recursive: true, force: true });
	}

	return steps.failed ? 1 : 0;
};
