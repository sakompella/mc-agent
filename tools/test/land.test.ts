import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const lamo = resolve(import.meta.dir, "../src/lamo.ts");

/** The gate: logs where and how it ran, commits on the branch when GATE_COMMIT is set, and exits GATE_EXIT. */
const boundedStub = `#!/usr/bin/env bash
printf '%s|%s|%s\\n' "$PWD" "$BOUNDED_UNIT" "$*" >> "$LAND_LOG"
[[ ! -e package.json ]] || printf 'installed:%s\\n' "$(ls node_modules)" >> "$LAND_LOG"
[[ -z \${GATE_COMMIT-} ]] || git commit -q --allow-empty -m moved
exit "\${GATE_EXIT:-0}"
`;

let base = "";

let main = "";

let worktree = "";

let log = "";

const env = (extra: Record<string, string> = {}) => ({ ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", LAND_LOG: log, ...extra });

function git(cwd: string, ...args: string[]): string {
	const result = Bun.spawnSync(["git", ...args], { cwd, env: env() });

	expect(result.exitCode, result.stderr.toString()).toBe(0);

	return result.stdout.toString().trim();
}

function land(args: readonly string[], extra: Record<string, string> = {}, cwd = main) {
	const result = Bun.spawnSync([process.execPath, lamo, "land", ...args], { cwd, env: env(extra), timeout: 20_000 });

	return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
}

function commitFile(cwd: string, name: string, text: string): void {
	const path = join(cwd, name);

	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
	git(cwd, "add", name);
	git(cwd, "commit", "-qm", `change ${name}`);
}

const gateRuns = (): string[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "land-"));
	main = join(base, "main");
	worktree = join(base, "feature");
	log = join(base, "gate");
	mkdirSync(main);
	git(main, "init", "-q", "-b", "main");
	git(main, "config", "user.name", "Land test");
	git(main, "config", "user.email", "land@example.invalid");
	commitFile(main, "tools/bounded.sh", boundedStub);
	chmodSync(join(main, "tools/bounded.sh"), 0o755);
	git(main, "add", "tools/bounded.sh");
	git(main, "commit", "-qm", "executable gate");
	git(main, "worktree", "add", "-q", "-b", "feat/x", worktree);
});

afterEach(() => {
	rmSync(base, { recursive: true, force: true });
});

test("usage errors exit 2 and --help prints usage", () => {
	expect(land([])).toEqual({ code: 2, output: "usage: tools/land.sh [--push] BRANCH [SUMMARY]\n" });
	expect(land(["--push"]).code).toBe(2);
	expect(land(["--bogus"]).code).toBe(2);
	expect(land(["--push", "--bogus"]).code).toBe(2);
	expect(land(["a", "b", "c"]).code).toBe(2);
	expect(land(["--help"])).toEqual({ code: 0, output: "usage: tools/land.sh [--push] BRANCH [SUMMARY]\n" });
});

test("lamo --help lists every command", () => {
	const help = Bun.spawnSync([process.execPath, lamo, "--help"], { cwd: main, env: env() });

	expect(help.exitCode).toBe(0);
	const out = help.stdout.toString();

	for (const name of ["verify", "land", "mc", "clients"]) expect(out).toContain(`  ${name} `);
});

test("landing refuses a checkout without main, a dirty main, a branch with no worktree or main's own, and a dirty worktree", () => {
	commitFile(worktree, "a.txt", "a\n");
	expect(land(["feat/x"], {}, worktree).output).toBe("land: run it from the checkout that has main checked out\n");
	writeFileSync(join(main, "tools/bounded.sh"), "changed\n");
	expect(land(["feat/x"]).output).toBe("land: the main checkout has uncommitted changes\n");
	git(main, "checkout", "--", "tools/bounded.sh");
	expect(land(["feat/none"]).output).toBe("land: no worktree has feat/none checked out\n");
	expect(land(["main"]).output).toBe("land: main is the main checkout's own branch\n");
	writeFileSync(join(worktree, "untracked.txt"), "x\n");
	const dirty = land(["feat/x"]);

	expect(dirty).toEqual({ code: 1, output: `land: ${worktree} has uncommitted or untracked files\n` });
	expect(gateRuns()).toEqual([]);
});

test("one commit is rebased on a moved main, gated in its worktree and fast-forwarded; the worktree goes, the branch stays, --push pushes main", () => {
	const origin = join(base, "origin.git");

	git(base, "init", "-q", "--bare", origin);
	git(main, "remote", "add", "origin", origin);
	commitFile(worktree, "a.txt", "a\n");
	commitFile(main, "b.txt", "b\n");
	const result = land(["--push", "feat/x", "ignored for one commit"]);

	expect(result.code, result.output).toBe(0);
	expect(result.output).toContain("land: the gate runs as lamo-gate-feat-x.scope");
	expect(gateRuns()).toEqual([`${worktree}|lamo-gate-feat-x|nix develop -c bun ${join(main, "tools/src/lamo.ts")} verify main`]);
	expect(git(main, "rev-parse", "main")).toBe(git(main, "rev-parse", "feat/x"));
	expect(git(main, "log", "--format=%s", "main")).toBe("change a.txt\nchange b.txt\nexecutable gate\nchange tools/bounded.sh");
	expect(result.output).toContain(`land: feat/x is on main at ${git(main, "rev-parse", "--short", "HEAD")}; removed ${worktree}`);
	expect(existsSync(worktree)).toBe(false);
	expect(git(origin, "rev-parse", "main")).toBe(git(main, "rev-parse", "main"));
});

test("a branch is gated with the packages its own lockfile names, whether land rebased it or it was rebased by hand", () => {
	const dependency = (cwd: string, name: string): void => {
		mkdirSync(join(cwd, "vendor", name), { recursive: true });
		writeFileSync(join(cwd, "vendor", name, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
		writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "checkout", private: true, dependencies: { [name]: `file:./vendor/${name}` } }));
		rmSync(join(cwd, "node_modules"), { recursive: true, force: true });
		expect(Bun.spawnSync([process.execPath, "install"], { cwd, env: env() }).exitCode).toBe(0);
	};

	writeFileSync(join(worktree, ".gitignore"), "node_modules\n");
	dependency(worktree, "bumped");
	git(worktree, "add", "-A");
	git(worktree, "commit", "-qm", "bump");
	rmSync(join(worktree, "node_modules"), { recursive: true });
	commitFile(main, "b.txt", "b\n");
	expect(land(["feat/x"], { GATE_EXIT: "1" }).output).toContain("land: the gate failed on feat/x");
	expect(gateRuns().at(-1)).toBe("installed:bumped");
	rmSync(join(worktree, "node_modules"), { recursive: true });
	const result = land(["feat/x"]);

	expect(result.output).toContain("land: feat/x already has main");
	expect(result.code, result.output).toBe(0);
	expect(gateRuns().at(-1)).toBe("installed:bumped");
});

test("several commits that already have main merge with --no-ff and the summary", () => {
	commitFile(worktree, "a.txt", "a\n");
	commitFile(worktree, "b.txt", "b\n");
	const result = land(["feat/x", "two files"]);

	expect(result.code, result.output).toBe(0);
	expect(result.output).toContain("land: feat/x already has main");
	expect(git(main, "rev-list", "--parents", "-n", "1", "main").split(" ")).toHaveLength(3);
	expect(git(main, "log", "-1", "--format=%s", "main")).toBe("Merge branch feat/x: two files");
	expect(git(main, "rev-parse", "main^2")).toBe(git(main, "rev-parse", "feat/x"));
});

test("a branch that does not rebase cleanly is left as it was", () => {
	commitFile(worktree, "a.txt", "branch\n");
	commitFile(main, "a.txt", "main\n");
	const head = git(main, "rev-parse", "feat/x");
	const result = land(["feat/x"]);

	expect(result.code).toBe(1);
	expect(result.output).toContain("land: feat/x does not rebase cleanly on main; rebase it by hand");
	expect(git(main, "rev-parse", "feat/x")).toBe(head);
	expect(git(worktree, "status", "--porcelain")).toBe("");
	expect(gateRuns()).toEqual([]);
});

test("nothing lands when the branch has no new commits, the gate fails, or the branch moves while the gate runs", () => {
	const before = git(main, "rev-parse", "main");

	expect(land(["feat/x"]).output).toContain("land: feat/x has no commits that main lacks");
	commitFile(worktree, "a.txt", "a\n");
	expect(land(["feat/x"], { GATE_EXIT: "1" }).output).toContain("land: the gate failed on feat/x");
	expect(land(["feat/x"], { GATE_COMMIT: "1" }).output).toContain("land: feat/x moved while the gate ran; land it again");
	expect(git(main, "rev-parse", "main")).toBe(before);
	expect(existsSync(worktree)).toBe(true);
});
