import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const hooks = resolve(import.meta.dir, "../git-hooks");

const repoRoot = resolve(import.meta.dir, "../..");

const packageDirs = [".", "sandbox", "mcsdk", "testbots"];

const linkedTools = ["git", "bash", "dirname"];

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

const logInstalls = '[[ $1 == install ]] || exit 0\nprintf "%s %s\\n" "$PWD" "$*" >> "$HOOK_LOG"\n';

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
	tool("verify-result", "exit 0\n");
	write("tools/verify.sh", '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$HOOK_LOG.verify"\nexec verify-result\n');
	chmodSync(join(repo, "tools/verify.sh"), 0o755);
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

test("pre-commit runs the staged checks and a failure blocks the commit", () => {
	tool("verify-result", "exit 1\n");
	write("a.ts", "x\n");
	git("add", "a.ts");
	expect(run("git", "commit", "-qm", "blocked").code).not.toBe(0);
	tool("verify-result", "exit 0\n");
	git("commit", "-qm", "checked");
	expect(readFileSync(`${log}.verify`, "utf8")).toBe("--staged\n--staged\n");
});
