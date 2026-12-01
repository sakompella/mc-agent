import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const hooks = resolve(import.meta.dir, "../git-hooks");

const repoRoot = resolve(import.meta.dir, "../..");

const packageDirs = [".", "sandbox", "mcsdk", "testbots"];

const linkedTools = ["git", "bash", "dirname", "mkdir", "mktemp", "rm", "cat", "sort", "env", "timeout"];

let base = "";

let repo = "";

let bin = "";

let log = "";

function run(...args: string[]) {
	const result = Bun.spawnSync(args, { cwd: repo, env: { PATH: bin, HOME: base, HOOK_LOG: log }, timeout: 10_000 });

	return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
}

function git(...args: string[]): void {
	const result = run("git", ...args);

	expect(result.code, result.output).toBe(0);
}

function write(name: string, text: string): void {
	const path = join(repo, name);

	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

function tool(name: string, script: string): void {
	const path = join(bin, name);

	writeFileSync(path, `#!/usr/bin/env bash\n${script}`);
	chmodSync(path, 0o755);
}

function linkTool(name: string): void {
	const path = Bun.which(name);

	if (path === null) throw new Error(`${name} is not on PATH`);
	symlinkSync(path, join(bin, name));
}

function commit(): void {
	git("add", ".");
	git("commit", "-qm", "fixture");
}

function calls(): string[] {
	return existsSync(log)
		? readFileSync(log, "utf8")
				.split("\n")
				.filter((line) => line !== "")
		: [];
}

function clearCalls(): void {
	if (existsSync(log)) unlinkSync(log);
}

function commitTakes(message: string) {
	const started = performance.now();
	const result = run("git", "commit", "-qm", message);

	return { ...result, seconds: (performance.now() - started) / 1000 };
}

const logInstalls = '[[ $1 == install ]] || exit 0\nprintf "%s %s\\n" "$PWD" "$*" >> "$HOOK_LOG"\n';

const logDirAndArgs = 'printf "%s %s\\n" "${PWD##*/}" "$*" >> "$HOOK_LOG"\n';

beforeEach(() => {
	mkdirSync(join(repoRoot, ".scratch"), { recursive: true });
	base = mkdtempSync(join(repoRoot, ".scratch", "hooks-"));
	repo = join(base, "repo");
	bin = join(base, "bin");
	log = join(base, "calls");
	mkdirSync(repo);
	mkdirSync(bin);
	linkedTools.forEach(linkTool);
	git("init", "-b", "main");
	git("config", "user.name", "Hook test");
	git("config", "user.email", "hook@example.invalid");

	for (const dir of packageDirs) {
		write(`${dir}/package.json`, "{}\n");
		write(`${dir}/bun.lock`, "base\n");
	}

	cpSync(hooks, join(repo, "tools/git-hooks"), { recursive: true });
	cpSync(join(repoRoot, "tools/verify.sh"), join(repo, "tools/verify.sh"));
	commit();
	git("config", "core.hooksPath", "tools/git-hooks");
});

afterEach(() => {
	rmSync(base, { recursive: true, force: true });
});

test("a merge installs once in each package whose manifest or lockfile changed", () => {
	tool("bun", logInstalls);
	git("checkout", "-b", "dependency");
	write("sandbox/bun.lock", "new\n");
	write("sandbox/package.json", '{"new": true}\n');
	write("mcsdk/package.json", '{"new": true}\n');
	write("bun.lock", "new\n");
	write("testbots/bun.lock", "new\n");
	commit();
	git("checkout", "main");
	clearCalls();
	git("merge", "--no-ff", "dependency", "-m", "merge dependency");
	expect(calls()).toEqual([`${repo} install`, `${repo}/sandbox install`, `${repo}/mcsdk install`, `${repo}/testbots install`]);
});

test("a new worktree installs in every package", () => {
	const worktree = join(base, "worktree");

	tool("bun", logInstalls);
	const result = run("git", "worktree", "add", "-q", worktree);

	expect(result.code, result.output).toBe(0);
	expect(result.output).not.toContain("fatal");
	expect(calls()).toEqual(packageDirs.map((dir) => (dir === "." ? `${worktree} install` : `${worktree}/${dir} install`)));
});

test("workspace packages install through the root, not on their own", () => {
	tool("bun", logInstalls);
	git("checkout", "-b", "dependency");
	write("run-viewer/package.json", '{"new": true}\n');
	write("run-viewer/bun.lock", "new\n");
	commit();
	git("checkout", "main");
	expect(calls()).toEqual([]);
});

test("a checkout ignores file checkouts and unrelated changes", () => {
	tool("bun", '[[ $1 == install ]] || exit 0\nprintf "install\\n" >> "$HOOK_LOG"\n');
	git("checkout", "-b", "dependency");
	write("bun.lock", "new\n");
	commit();
	expect(calls()).toEqual([]);
	git("checkout", "main");
	expect(calls()).toEqual(["install"]);
	git("checkout", "dependency", "--", "bun.lock");
	expect(calls()).toEqual(["install"]);
});

test("the Nix fallback and a failed install do not fail the checkout", () => {
	tool("nix", '[[ $* == *install* ]] && printf "%s\\n" "$*" >> "$HOOK_LOG"\nexit 1\n');
	git("checkout", "-b", "dependency");
	write("bun.lock", "new\n");
	commit();
	const result = run("git", "checkout", "main");

	expect(result.code, result.output).toBe(0);
	expect(result.output).toContain("install failed");
	expect(calls()).toEqual([`develop ${repo} -c bun install --cwd ${repo}/.`]);
});

test("missing install tools do not fail the checkout", () => {
	git("checkout", "-b", "dependency");
	write("bun.lock", "new\n");
	commit();
	const result = run("git", "checkout", "main");

	expect(result.code, result.output).toBe(0);
	expect(result.output).toContain("Bun and Nix unavailable");
});

test("pre-commit lints the index and skips deleted and unstaged files", () => {
	tool("oxlint", 'shift 2\nfor file in "$@"; do printf "%s\\n" "${file##*/}" >> "$HOOK_LOG"; cat "$file" >> "$HOOK_LOG"; done\n');
	write("space name.ts", "staged\n");
	write("deleted.ts", "old\n");
	commit();
	clearCalls();
	write("space name.ts", "index\n");
	git("add", "space name.ts");
	write("space name.ts", "unstaged\n");
	git("rm", "deleted.ts");
	write("unstaged.ts", "ignored\n");
	const result = commitTakes("staged only");

	expect(result.code, result.output).toBe(0);
	expect(result.seconds).toBeLessThan(5);
	expect(calls()).toEqual(["space name.ts", "index"]);
});

test("pre-commit lints with the staged Oxlint config", () => {
	tool("oxlint", 'cat "$2" >> "$HOOK_LOG"\n');
	write(".oxlintrc.json", "staged config\n");
	git("add", ".oxlintrc.json");
	write(".oxlintrc.json", "unstaged config\n");
	write("a.ts", "x\n");
	git("add", "a.ts");
	git("commit", "-qm", "config");
	expect(calls()).toEqual(["staged config"]);
});

test("pre-commit blocks staged whitespace and lint errors", () => {
	write("bad.ts", "bad  \n");
	git("add", "bad.ts");
	expect(run("git", "commit", "-qm", "bad whitespace").code).not.toBe(0);
	write("bad.ts", "bad\n");
	git("add", "bad.ts");
	tool("oxlint", "exit 1\n");
	expect(run("git", "commit", "-qm", "bad lint").code).not.toBe(0);
	tool("oxlint", "exit 0\n");
	tool("oxfmt", "exit 1\n");
	expect(run("git", "commit", "-qm", "bad format").code).not.toBe(0);
	write("bad.kt", "bad\n");
	git("add", "bad.kt");
	tool("oxfmt", "exit 0\n");
	tool("ktfmt", "exit 1\n");
	expect(run("git", "commit", "-qm", "bad Kotlin format").code).not.toBe(0);
});

test("the type check runs once in each package with staged sources", () => {
	tool("bun", logDirAndArgs);

	const sources = ["sandbox/a.ts", "sandbox/b.ts", "mcsdk/src/c.ts", "testbots/d.ts", "run-viewer/README.md", "liveeval/src/e.ts", "tools/src/f.ts", "tools/oxlint/anti-slop/g.ts"];

	for (const name of sources) write(name, "x\n");
	git("add", ...sources);
	git("commit", "-qm", "sources");
	expect(calls()).toEqual(["repo tools/src/test-packages.ts", "repo run --cwd liveeval check", "repo run --cwd sandbox check", "repo run --cwd testbots check", "repo run --cwd tools check"]);
});

test("the type check skips unrelated changes and blocks failures", () => {
	tool("bun", 'printf "%s\\n" "$*" >> "$HOOK_LOG"\nexit 1\n');
	write("sandbox/notes.md", "x\n");
	write("testbots/notes.txt", "x\n");
	git("add", ".");
	git("commit", "-qm", "no sources");
	expect(calls()).toEqual([]);
	write("run-viewer/src/a.ts", "x\n");
	git("add", ".");
	expect(run("git", "commit", "-qm", "broken types").code).not.toBe(0);
});

test("a missing Bun skips the type check", () => {
	write("sandbox/a.ts", "x\n");
	git("add", ".");
	const result = run("git", "commit", "-qm", "no bun");

	expect(result.code, result.output).toBe(0);
	expect(result.output).toContain("skip typecheck sandbox");
});

test.skipIf(Bun.which("shellcheck") === null)("ShellCheck checks staged shell only", () => {
	linkTool("shellcheck");
	write("tools/space name.sh", "#!/bin/bash\nif true; then\n");
	git("add", "tools/space name.sh");
	write("tools/space name.sh", "#!/bin/bash\necho valid\n");
	const bad = run("git", "commit", "-qm", "bad shell");

	expect(bad.code).not.toBe(0);
	expect(bad.output).toContain("SC");
	git("add", "tools/space name.sh");
	write("tools/space name.sh", "#!/bin/bash\nif true; then\n");
	const good = commitTakes("valid staged shell");

	expect(good.code, good.output).toBe(0);
	expect(good.seconds).toBeLessThan(5);
});

test("Nix resolves the shell linter once", () => {
	tool("nix", 'printf "%s\\n" "$*" >> "$HOOK_LOG"\nprintf "%s\\n" "$PWD/shellcheck-stub"\n');
	write("shellcheck-stub", "#!/usr/bin/env bash\nexit 0\n");
	chmodSync(join(repo, "shellcheck-stub"), 0o755);
	write("tools/a.sh", "echo 1\n");
	write("tools/b.sh", "echo 2\n");
	git("add", "tools/a.sh", "tools/b.sh");
	git("commit", "-qm", "Nix lint");
	expect(calls()).toHaveLength(1);
	expect(calls()[0]).toContain("develop");
});

test("a missing linter is reported and fast", () => {
	write("good.ts", "fine\n");
	git("add", "good.ts");
	const result = commitTakes("no lint installed");

	expect(result.code, result.output).toBe(0);
	expect(result.output).toContain("skip oxlint");
	expect(result.seconds).toBeLessThan(5);
});

/** A branch off main that changes the sandbox and testbots while main moves on, checked out with no calls logged yet. */
function sandboxBranch(system: string): void {
	tool("bun", logDirAndArgs);
	tool("nix", logDirAndArgs);
	tool("oxlint", "exit 0\n");
	tool("oxfmt", "exit 0\n");
	tool("uname", `echo ${system}\n`);
	git("checkout", "-b", "feature");
	write("mcsdk/src/a.ts", "x\n");
	write("testbots/b.ts", "x\n");
	commit();
	git("checkout", "main");
	write("core/c.ts", "x\n");
	commit();
	git("checkout", "feature");
	clearCalls();
}

test("the merge gate checks and tests every package the branch touched, with the sandbox images built and loaded first", () => {
	sandboxBranch("Linux");
	const result = run("bash", "tools/verify.sh", "main");

	expect(result.code, result.output).toBe(0);
	expect(calls()).toEqual([
		"repo tools/src/test-packages.ts",
		"repo run --cwd sandbox check",
		"repo run --cwd testbots check",
		"repo build .#sandbox-image --out-link .verify/sandbox-image",
		"repo sandbox/src/cli.ts load .verify/sandbox-image",
		"repo build .#sandbox-probe-image --out-link .verify/sandbox-probe-image",
		"repo sandbox/src/cli.ts load .verify/sandbox-probe-image",
		"repo test --cwd sandbox --timeout 60000",
		"repo run --cwd testbots test",
	]);
	expect(result.output).toMatch(/^pass test testbots +\d+\.\ds$/m);
});

test("on a Mac the merge gate skips the Linux-only sandbox images and runs the sandbox tests that need none", () => {
	sandboxBranch("Darwin");
	const result = run("bash", "tools/verify.sh", "main");

	expect(result.code, result.output).toBe(0);
	expect(result.output).toMatch(/^skip images +the sandbox images are Linux only$/m);
	expect(calls()).toEqual([
		"repo tools/src/test-packages.ts",
		"repo run --cwd sandbox check",
		"repo run --cwd testbots check",
		"repo test --cwd sandbox --timeout 60000",
		"repo run --cwd testbots test",
	]);
});

test("a branch that only deletes or moves modules checks and tests their packages, and lints no deleted file", () => {
	tool("bun", logDirAndArgs);
	tool("oxlint", 'printf "oxlint %s\\n" "${*:3}" >> "$HOOK_LOG"\n');
	tool("oxfmt", "exit 0\n");
	write("core/src/gone.ts", "x\n");
	write("liveeval/src/moved.ts", "x\n");
	commit();
	git("checkout", "-b", "removal");
	git("rm", "-q", "core/src/gone.ts");
	git("mv", "liveeval/src/moved.ts", "tools/moved.ts");
	git("commit", "-qm", "remove", "--no-verify");
	clearCalls();
	const result = run("bash", "tools/verify.sh", "main");

	expect(result.code, result.output).toBe(0);
	expect(calls()).toEqual([
		"repo tools/src/test-packages.ts",
		`oxlint ${repo}/tools/moved.ts`,
		"repo run --cwd core check",
		"repo run --cwd liveeval check",
		"repo run --cwd tools check",
		"repo run --cwd core test",
		"repo run --cwd liveeval test",
		"repo run --cwd tools test",
	]);
});

test("pre-commit type-checks the package of a staged deletion", () => {
	tool("bun", logDirAndArgs);
	write("core/src/gone.ts", "x\n");
	commit();
	clearCalls();
	git("rm", "-q", "core/src/gone.ts");
	git("commit", "-qm", "remove");
	expect(calls()).toEqual(["repo tools/src/test-packages.ts", "repo run --cwd core check"]);
});

test("the merge gate fails on a failing test, a missing tool or a dirty tree", () => {
	tool("bun", "[[ ${*: -1} == test ]] && exit 1\nexit 0\n");
	tool("oxlint", "exit 0\n");
	git("checkout", "-b", "feature");
	write("testbots/b.ts", "x\n");
	commit();
	const result = run("bash", "tools/verify.sh", "main");

	expect(result.code).not.toBe(0);
	expect(result.output).toContain("fail test testbots");
	expect(result.output).toContain("fail oxfmt");
	write("testbots/b.ts", "y\n");
	expect(run("bash", "tools/verify.sh", "main").output).toContain("commit or stash");
});
