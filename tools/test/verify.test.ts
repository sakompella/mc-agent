import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gradleSteps, testSteps, trainingStep } from "../src/verify/gate.ts";
import { select } from "../src/verify/select.ts";
import type { RunOptions, StepBody, Steps } from "../src/verify/steps.ts";

const repoRoot = resolve(import.meta.dir, "../..");

const lamo = join(repoRoot, "tools/src/lamo.ts");

const linkedTools = ["git", "bash", "cat", "timeout"];

let base = "";

let repo = "";

let bin = "";

let log = "";

/** Steps that record each step's commands instead of running them; `read` answers each command a step reads, null as a failed command. */
class Recorder implements Steps {
	readonly calls: string[] = [];

	constructor(private readonly read: string | null = "/nix/store/jdk25") {}

	async step(name: string, body: StepBody): Promise<void> {
		const record = async (argv: readonly string[], options: RunOptions = {}): Promise<boolean> => {
			const where = options.cwd === undefined ? "" : ` in ${options.cwd}`;
			const required = options.env?.["LAMO_REQUIRE_IMAGES"] === undefined ? "" : " requiring images";

			this.calls.push(`${name}: ${argv.join(" ")}${where}${required}`);

			return true;
		};

		await body({ run: record, read: async (argv) => ((await record(argv)) ? (this.read ?? undefined) : undefined) });
	}

	async tool(name: string, tool: string, args: readonly string[]): Promise<void> {
		this.calls.push(`${name}: ${tool} ${args.join(" ")}`);
	}

	skip(name: string, reason: string): void {
		this.calls.push(`skip ${name}: ${reason}`);
	}
}

function run(...args: string[]) {
	const started = performance.now();
	const result = Bun.spawnSync([process.execPath, lamo, "verify", ...args], { cwd: repo, env: { PATH: bin, HOME: base, HOOK_LOG: log }, timeout: 20_000 });

	return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString(), seconds: (performance.now() - started) / 1000 };
}

function git(...args: string[]): void {
	const result = Bun.spawnSync(["git", ...args], { cwd: repo, env: { PATH: bin, HOME: base } });

	expect(result.exitCode, result.stderr.toString()).toBe(0);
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

const logDirAndArgs = 'printf "%s %s\\n" "${PWD##*/}" "$*" >> "$HOOK_LOG"\n';

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "verify-"));
	repo = join(base, "repo");
	bin = join(base, "bin");
	log = join(base, "calls");
	mkdirSync(repo);
	mkdirSync(bin);
	linkedTools.forEach(linkTool);
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Verify test");
	git("config", "user.email", "verify@example.invalid");
	write("package.json", "{}\n");
	commit();
});

afterEach(() => {
	rmSync(base, { recursive: true, force: true });
});

test("staged, only a package's type-checked files select it; deletions select but are not linted; lint configs lint every file but select nothing", () => {
	const changed = ["sandbox/notes.md", "mcsdk/src/a.ts", "core/src/gone.ts", "tools/oxlint/rule.ts", "mod/src/A.kt", "tools/git-hooks/pre-commit", "tools/x.sh", "README.md"];
	const selection = select(changed, changed.toSpliced(2, 1), true, ["core", "tools"]);

	expect([...selection.packages]).toEqual(["sandbox", "core"]);
	expect([...selection.gradle]).toEqual(["mod"]);
	expect(selection.allTs).toBe(true);
	expect(selection.ts).toEqual(["mcsdk/src/a.ts", "tools/oxlint/rule.ts"]);
	expect(selection.kotlin).toEqual(["mod/src/A.kt"]);
	expect(selection.shell).toEqual(["tools/git-hooks/pre-commit", "tools/x.sh"]);
	expect(select(["training/a.py", "flake.lock"], [], true, []).training).toBe(false);
});

test("in the merge gate any file selects its package, the root manifests the workspaces, the flake every package and detekt.yml both Gradle projects", () => {
	expect([...select(["testbots/notes.md"], [], false, []).packages]).toEqual(["testbots"]);
	expect([...select(["bun.lock"], [], false, ["core", "tools"]).packages]).toEqual(["core", "tools"]);
	expect(select(["bun.lock"], [], false, []).allTs).toBe(true);
	expect(new Set(select(["flake.lock"], [], false, []).packages)).toEqual(new Set(["core", "liveeval", "run-viewer", "testbots", "tools", "sandbox"]));
	expect([...select(["detekt.yml", "server-plugin/x.kt"], [], false, []).gradle]).toEqual(["mod", "server-plugin"]);
	expect(select(["sandboxed.ts", "tools"], [], false, []).packages.size).toBe(0);
});

test("in the merge gate training/, mcsdk/, sandbox/ and the flake select training's tests; other paths do not", () => {
	for (const file of ["training/a.py", "mcsdk/README.md", "sandbox/src/a.ts", "flake.lock"]) expect(select([file], [], false, []).training).toBe(true);
	expect(select(["liveeval/src/a.ts", "sandboxed.ts"], [], false, []).training).toBe(false);
});

test("training's tests run with the locked dependencies in training/", async () => {
	const steps = new Recorder();

	await trainingStep(steps, "/r");
	expect(steps.calls).toEqual(["test training: timeout 900 uv run --locked pytest -q in /r/training"]);
});

test("on Linux the sandbox images are built into the run's scratch, loaded and required; on a Mac they are skipped", async () => {
	const linux = new Recorder();

	await testSteps(linux, "/r", ["core", "sandbox"], "linux", ".verify/run.x");
	expect(linux.calls).toEqual([
		"test core: timeout 900 bun run --cwd core test --timeout 60000",
		"images: nix build .#sandbox-image --out-link .verify/run.x/sandbox-image",
		"images: bun sandbox/src/cli.ts load .verify/run.x/sandbox-image",
		"images: nix build .#sandbox-probe-image --out-link .verify/run.x/sandbox-probe-image",
		"images: bun sandbox/src/cli.ts load .verify/run.x/sandbox-probe-image",
		"test sandbox: timeout 1800 bun test --cwd sandbox --timeout 60000 requiring images",
		"act runtimes: ps -axww -o pid=,args=",
	]);
	const mac = new Recorder();

	await testSteps(mac, "/r", ["sandbox"], "darwin", ".verify/run.x");
	expect(mac.calls).toEqual(["skip images: the sandbox images are Linux only", "test sandbox: timeout 1800 bun test --cwd sandbox --timeout 60000", "act runtimes: ps -axww -o pid=,args="]);
});

test("act runtimes of the checkout still running after the sandbox's tests fail the gate and are ended; another checkout's, and other programs naming the runtime, are left alone", async () => {
	const listed = ["   41 /nix/store/bun/bin/bun /r/mcsdk/commands/act.ts /tmp/lamo-act-a", "   42 bun /other/mcsdk/commands/act.ts /tmp/lamo-act-b", "   43 nvim /r/mcsdk/commands/act.ts"];
	const steps = new Recorder(listed.join("\n"));
	const failed = await testSteps(steps, "/r", ["sandbox"], "darwin", ".verify/run.x").catch((error: Error) => error.message);

	expect(failed).toContain("41 /nix/store/bun/bin/bun /r/mcsdk/commands/act.ts");
	expect(failed).not.toContain("nvim");
	expect(steps.calls.at(-1)).toBe("act runtimes: kill 41");
});

test("a failing ps fails the act runtimes step", async () => {
	await expect(testSteps(new Recorder(null), "/r", ["sandbox"], "darwin", ".verify/run.x")).rejects.toThrow("ps failed");
});

test("detekt runs for every Gradle project before any build, with the flake's JDKs and no daemons", async () => {
	const steps = new Recorder();

	const gradle = (task: string, dir: string, cache: string, tasks: string) =>
		`${task}: timeout 1800 nix shell /r#jdk21 --command ./gradlew --no-daemon --project-cache-dir ${process.env["XDG_CACHE_HOME"] || join(process.env["HOME"] ?? "", ".cache")}/${cache} -Porg.gradle.java.installations.paths=/nix/store/jdk25 -Pkotlin.compiler.execution.strategy=in-process ${tasks} in /r/${dir}`;

	const jdk = (task: string) => `${task}: nix build --no-link --print-out-paths /r#jdk25`;

	await gradleSteps(steps, "/r", ["mod", "server-plugin"]);
	expect(steps.calls).toEqual([
		jdk("detekt mod"),
		gradle("detekt mod", "mod", "lamo-gradle", "detektMain detektTest detektProbe"),
		jdk("detekt server-plugin"),
		gradle("detekt server-plugin", "server-plugin/lamo-telemetry", "lamo-plugin-gradle", "detektMain detektTest"),
		jdk("build mod"),
		gradle("build mod", "mod", "lamo-gradle", "build"),
		jdk("build server-plugin"),
		gradle("build server-plugin", "server-plugin/lamo-telemetry", "lamo-plugin-gradle", "build"),
	]);
});

test("staged, the linters read the index, not deleted or unstaged files, and the scratch directory is removed", () => {
	tool("oxlint", 'shift 2\nfor file in "$@"; do printf "%s\\n" "${file##*/}" >> "$HOOK_LOG"; cat "$file" >> "$HOOK_LOG"; done\n');
	write("space name.ts", "staged\n");
	write("deleted.ts", "old\n");
	commit();
	write("space name.ts", "index\n");
	git("add", "space name.ts");
	write("space name.ts", "unstaged\n");
	git("rm", "-q", "deleted.ts");
	write("unstaged.ts", "ignored\n");
	const result = run("--staged");

	expect(result.code, result.output).toBe(0);
	expect(result.seconds).toBeLessThan(5);
	expect(calls()).toEqual(["space name.ts", "index"]);
	expect(readdirSync(join(repo, ".verify"))).toEqual([]);
});

test("staged, the linters use the staged Oxlint config", () => {
	tool("oxlint", 'cat "$2" >> "$HOOK_LOG"\n');
	write(".oxlintrc.json", "staged config\n");
	git("add", ".oxlintrc.json");
	write(".oxlintrc.json", "unstaged config\n");
	write("a.ts", "x\n");
	git("add", "a.ts");
	expect(run("--staged").code).toBe(0);
	expect(calls()).toEqual(["staged config"]);
});

test("staged whitespace, lint, format and Kotlin format errors fail", () => {
	write("bad.ts", "bad  \n");
	git("add", "bad.ts");
	expect(run("--staged").output).toMatch(/^fail whitespace +\d+\.\ds$/m);
	write("bad.ts", "bad\n");
	git("add", "bad.ts");
	tool("oxlint", "echo lint finding; exit 1\n");
	const lint = run("--staged");

	expect(lint.code).toBe(1);
	expect(lint.output).toContain("lint finding");
	tool("oxlint", "exit 0\n");
	tool("oxfmt", "exit 1\n");
	expect(run("--staged").output).toContain("fail oxfmt");
	write("bad.kt", "bad\n");
	git("add", "bad.kt");
	tool("oxfmt", "exit 0\n");
	tool("ktfmt", "exit 1\n");
	expect(run("--staged").output).toContain("fail ktfmt");
});

test("staged, the real Oxlint config lints run-viewer/src/app with the Foldkit rules", () => {
	symlinkSync(join(repoRoot, "node_modules"), join(repo, "node_modules"));
	symlinkSync(process.execPath, join(bin, "node"));
	write(".gitignore", "/node_modules\n");

	for (const path of [".oxlintrc.json", ".oxfmtrc.json", "tools/oxlint"]) cpSync(join(repoRoot, path), join(repo, path), { recursive: true });
	commit();
	tool("bun", "exit 0\n");
	write("run-viewer/src/app/counter.ts", "export let counter = 1;\n");
	git("add", "run-viewer/src/app/counter.ts");
	const bad = run("--staged");

	expect(bad.code, bad.output).toBe(1);
	expect(bad.output).toContain("foldkit(no-module-level-mutable-state)");
	write("run-viewer/src/app/counter.ts", "export const counter = 1;\n");
	git("add", "run-viewer/src/app/counter.ts");
	const good = run("--staged");

	expect(good.code, good.output).toBe(0);
	expect(good.output).toMatch(/^pass oxlint .*\n^pass oxfmt .*\n^pass typecheck run-viewer/m);
	expect(readdirSync(join(repo, ".verify"))).toEqual([]);
});

test("staged, the type check runs once in each package with staged sources or whose TypeScript imports one", () => {
	tool("bun", logDirAndArgs);
	write("tools/src/user.ts", 'import "../../core/src/used.ts";\n');
	write("core/src/used.ts", "export {};\n");
	commit();
	clearCalls();
	const sources = ["sandbox/a.ts", "mcsdk/src/c.ts", "testbots/d.ts", "run-viewer/README.md", "liveeval/src/e.ts", "tools/oxlint/anti-slop/g.ts", "core/src/used.ts"];

	for (const name of sources) write(name, "x\n");
	git("add", ...sources);
	expect(run("--staged").code).toBe(0);
	expect(calls()).toEqual(["repo run --cwd core check", "repo run --cwd liveeval check", "repo run --cwd sandbox check", "repo run --cwd testbots check", "repo run --cwd tools check"]);
});

test("staged, missing tools skip their steps quickly, a failing type check fails, and Nix resolves a missing tool once", () => {
	write("sandbox/a.ts", "x\n");
	git("add", ".");
	const missing = run("--staged");

	expect(missing.code, missing.output).toBe(0);
	expect(missing.output).toMatch(/^skip oxlint +oxlint unavailable$/m);
	expect(missing.output).toContain("skip typecheck sandbox");
	expect(missing.seconds).toBeLessThan(5);
	tool("bun", "exit 1\n");
	expect(run("--staged").output).toContain("fail typecheck sandbox");
	tool("nix", 'printf "%s\\n" "$*" >> "$HOOK_LOG"\nprintf "%s\\n" "$PWD/shellcheck-stub"\n');
	write("shellcheck-stub", "#!/usr/bin/env bash\nexit 0\n");
	chmodSync(join(repo, "shellcheck-stub"), 0o755);
	write("tools/a.sh", "echo 1\n");
	write("tools/b.sh", "echo 2\n");
	git("reset", "-q");
	git("add", "tools/a.sh", "tools/b.sh");
	expect(run("--staged").output).toMatch(/^pass shellcheck/m);
	expect(calls()).toEqual([`develop ${repo} -c bash -c command -v "$1" bash shellcheck`]);
});

test.skipIf(Bun.which("shellcheck") === null)("ShellCheck checks the staged shell only", () => {
	linkTool("shellcheck");
	write("tools/space name.sh", "#!/bin/bash\nif true; then\n");
	git("add", "tools/space name.sh");
	write("tools/space name.sh", "#!/bin/bash\necho valid\n");
	const bad = run("--staged");

	expect(bad.code).toBe(1);
	expect(bad.output).toContain("SC");
	git("add", "tools/space name.sh");
	write("tools/space name.sh", "#!/bin/bash\nif true; then\n");
	expect(run("--staged").code).toBe(0);
});

test("the merge gate checks and tests every package the branch touched since its merge base, and leaves .verify empty", () => {
	tool("bun", logDirAndArgs);
	tool("oxlint", "exit 0\n");
	tool("oxfmt", "exit 0\n");
	git("checkout", "-q", "-b", "feature");
	write("liveeval/src/a.ts", "x\n");
	write("testbots/b.md", "x\n");
	commit();
	git("checkout", "-q", "main");
	write("core/c.ts", "x\n");
	commit();
	git("checkout", "-q", "feature");
	clearCalls();
	const result = run("main");

	expect(result.code, result.output).toBe(0);
	expect(calls()).toEqual(["repo run --cwd liveeval check", "repo run --cwd testbots check", "repo run --cwd liveeval test --timeout 60000", "repo run --cwd testbots test --timeout 60000"]);
	expect(result.output).toMatch(
		/^pass whitespace +\d+\.\ds\npass oxlint .*\npass oxfmt .*\npass typecheck liveeval .*\npass typecheck testbots .*\npass test liveeval .*\npass test testbots +\d+\.\ds$/m,
	);
	expect(readdirSync(join(repo, ".verify"))).toEqual([]);
});

test("a branch that only deletes or moves modules checks and tests their packages, and lints no deleted file", () => {
	tool("bun", logDirAndArgs);
	tool("oxlint", 'printf "oxlint %s\\n" "${*:3}" >> "$HOOK_LOG"\n');
	tool("oxfmt", "exit 0\n");
	write("core/src/gone.ts", "x\n");
	write("liveeval/src/moved.ts", "x\n");
	commit();
	git("checkout", "-q", "-b", "removal");
	git("rm", "-q", "core/src/gone.ts");
	mkdirSync(join(repo, "tools"));
	git("mv", "liveeval/src/moved.ts", "tools/moved.ts");
	git("commit", "-qm", "remove");
	clearCalls();
	const result = run("main");

	expect(result.code, result.output).toBe(0);
	expect(calls()).toEqual([
		`oxlint ${repo}/tools/moved.ts`,
		"repo run --cwd core check",
		"repo run --cwd liveeval check",
		"repo run --cwd tools check",
		"repo run --cwd core test --timeout 60000",
		"repo run --cwd liveeval test --timeout 60000",
		"repo run --cwd tools test --timeout 60000",
	]);
});

test("the merge gate fails on a failing test, a missing tool, a dirty tree, a bad base or a symlinked .verify", () => {
	tool("bun", "[[ $4 == test ]] && { echo test output; exit 1; }\nexit 0\n");
	tool("oxlint", "exit 0\n");
	git("checkout", "-q", "-b", "feature");
	write("testbots/b.ts", "x\n");
	commit();
	const result = run("main");

	expect(result.code).toBe(1);
	expect(result.output).toMatch(/^fail test testbots +\d+\.\ds\ntest output$/m);
	expect(result.output).toMatch(/^fail oxfmt +oxfmt unavailable$/m);
	expect(run("no-such-base").output).toContain("verify: git merge-base no-such-base HEAD exited");
	rmSync(join(repo, ".verify"), { recursive: true });
	symlinkSync(base, join(repo, ".verify"));
	expect(run("main").output).toContain(".verify is a symlink; remove it");
	write("testbots/b.ts", "y\n");
	const dirty = run("main");

	expect(dirty.code).toBe(1);
	expect(dirty.output).toContain("verify: commit or stash the working tree changes first");
	expect(run("main", "extra").code).toBe(2);
});
