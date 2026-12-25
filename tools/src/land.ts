// bun tools/src/lamo.ts land [--push] BRANCH [SUMMARY]
// Lands BRANCH, checked out in its own worktree, on main, from the main checkout (the worktree that has main checked out): rebases it on main unless
// main is already in it, runs the merge gate on it under tools/bounded.sh, merges it (fast-forward for one commit, otherwise --no-ff with
// "Merge branch BRANCH: SUMMARY"; ADR-0031), then removes its worktree. The branch itself stays. --push pushes main to origin.
// The gate builds and loads the sandbox images the branch needs (tools/src/verify.ts).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const USAGE = "usage: tools/land.sh [--push] BRANCH [SUMMARY]";

/** A reason landing stops, printed as `land: REASON`. */
class LandFailed extends Error {}

/** A git command's success and trimmed standard output. */
type GitRun = { readonly ok: boolean; readonly out: string };

/** Runs git in `cwd`; its errors go to stderr. */
const git = (cwd: string, ...args: string[]): GitRun => {
	const ran = Bun.spawnSync(["git", ...args], { cwd, stdin: "ignore", stderr: "inherit" });

	return { ok: ran.exitCode === 0, out: ran.stdout.toString().trim() };
};

/** The standard output of a git command that must succeed. */
const gitOut = (cwd: string, ...args: string[]): string => {
	const ran = git(cwd, ...args);

	if (!ran.ok) throw new Error(`git ${args.join(" ")} failed`);

	return ran.out;
};

/** Runs `argv` with this terminal's input and output; its exit status. */
const shown = async (argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<number> =>
	Bun.spawn([...argv], { cwd, env, stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited;

const mustShow = async (argv: readonly string[], cwd: string): Promise<void> => {
	if ((await shown(argv, cwd)) !== 0) throw new Error(`${argv.join(" ")} failed`);
};

/** The worktree that has `branch` checked out, from `git worktree list --porcelain`. */
const worktreeOf = (list: string, branch: string): string | undefined => {
	let path: string | undefined;

	for (const entry of list.split("\n")) {
		if (entry.startsWith("worktree ")) path = entry.slice("worktree ".length);
		else if (entry === `branch refs/heads/${branch}`) return path;
	}

	return undefined;
};

/** Checks the main checkout at `main` and finds the clean worktree of `branch`. */
const branchWorktree = (main: string, branch: string): string => {
	if (git(main, "symbolic-ref", "--quiet", "--short", "HEAD").out !== "main") throw new LandFailed("run it from the checkout that has main checked out");

	if (gitOut(main, "status", "--porcelain", "--untracked-files=no") !== "") throw new LandFailed("the main checkout has uncommitted changes");
	const worktree = worktreeOf(gitOut(main, "worktree", "list", "--porcelain"), branch);

	if (worktree === undefined) throw new LandFailed(`no worktree has ${branch} checked out`);

	if (worktree === main) throw new LandFailed(`${branch} is the main checkout's own branch`);

	if (gitOut(worktree, "status", "--porcelain") !== "") throw new LandFailed(`${worktree} has uncommitted or untracked files`);

	return worktree;
};

/** Installs the packages `worktree`'s own lockfiles name. During a rebase the hooks install main's, before the branch's commits are put back. */
const installPackages = async (worktree: string): Promise<void> => {
	for (const directory of [".", "sandbox", "mcsdk", "testbots"].map((name) => join(worktree, name))) {
		if (existsSync(join(directory, "package.json"))) await mustShow([process.execPath, "install", "--frozen-lockfile"], directory);
	}
};

const ahead = (main: string, head: string): number => Number(gitOut(main, "rev-list", "--count", `main..${head}`));

/** Rebases `branch` in `worktree` on main unless main is already in it, and installs its packages; the head to land. */
const rebased = async (main: string, worktree: string, branch: string): Promise<string> => {
	if (git(main, "merge-base", "--is-ancestor", "main", branch).ok) {
		console.log(`land: ${branch} already has main`);
	} else if ((await shown(["git", "-C", worktree, "rebase", "main"], main)) !== 0) {
		await shown(["git", "-C", worktree, "rebase", "--abort"], main);

		throw new LandFailed(`${branch} does not rebase cleanly on main; rebase it by hand`);
	}

	const head = gitOut(main, "rev-parse", branch);

	if (ahead(main, head) === 0) throw new LandFailed(`${branch} has no commits that main lacks`);
	await installPackages(worktree);

	return head;
};

/** Runs main's merge gate on `worktree`, in its own bounded scope named for `branch`: a branch does not check itself with a gate it changed. */
const gate = async (main: string, worktree: string, branch: string): Promise<void> => {
	const unit = `lamo-gate-${branch.replaceAll(/[^A-Za-z0-9_.-]/g, "-")}`;

	console.log(`land: the gate runs as ${unit}.scope`);

	if (
		(await shown([join(main, "tools", "bounded.sh"), "nix", "develop", "-c", "bun", join(main, "tools", "src", "lamo.ts"), "verify", "main"], worktree, { ...process.env, BOUNDED_UNIT: unit })) !== 0
	) {
		throw new LandFailed(`the gate failed on ${branch}`);
	}
};

/** Merges `head`, the gated head of `branch`, into main: fast-forward for one commit, otherwise a merge commit. The gate passed on this main and this head only. */
const merge = async (main: string, branch: string, head: string, summary: string): Promise<void> => {
	if (!git(main, "merge-base", "--is-ancestor", "main", head).ok) throw new LandFailed(`main moved while the gate ran; land ${branch} again`);

	if (gitOut(main, "rev-parse", branch) !== head) throw new LandFailed(`${branch} moved while the gate ran; land it again`);

	if (ahead(main, head) === 1) await mustShow(["git", "merge", "--ff-only", head], main);
	else await mustShow(["git", "merge", "--no-ff", "-m", `Merge branch ${branch}${summary === "" ? "" : `: ${summary}`}`, head], main);
};

/**
 * Removes `worktree`. Its launcher state has its own podman pause process, and files of the container user's subordinate uids, which only podman's user
 * namespace can remove. The host's podman will do for that: its user namespace maps the same subordinate ids, and it joins the user's usual pause process
 * rather than the state's.
 */
const removeWorktree = async (main: string, worktree: string): Promise<void> => {
	const podman = join(worktree, "sandbox", ".podman");
	const pause = join(podman, "run", "libpod", "tmp", "pause.pid");

	if (existsSync(pause)) {
		const pid = readFileSync(pause, "utf8").trim();
		const comm = join("/proc", pid, "comm");

		if (existsSync(comm) && readFileSync(comm, "utf8").trim() === "podman pause") process.kill(Number(pid));
	}

	if (existsSync(podman)) await mustShow(["podman", "unshare", "rm", "-rf", podman], main);
	await mustShow(["git", "worktree", "remove", worktree], main);
};

const landBranch = async (branch: string, summary: string, push: boolean): Promise<number> => {
	const main = gitOut(process.cwd(), "rev-parse", "--show-toplevel");
	const worktree = branchWorktree(main, branch);
	const head = await rebased(main, worktree, branch);

	await gate(main, worktree, branch);
	await merge(main, branch, head, summary);
	await removeWorktree(main, worktree);
	console.log(`land: ${branch} is on main at ${gitOut(main, "rev-parse", "--short", "HEAD")}; removed ${worktree}`);

	return push ? shown(["git", "push", "origin", "main"], main) : 0;
};

/** Lands the branch `args` name; the exit status. */
export const land = async (args: readonly string[]): Promise<number> => {
	if (args[0] === "--help" || args[0] === "-h") {
		console.log(USAGE);

		return 0;
	}

	const push = args[0] === "--push";
	const [branch, summary = "", ...extra] = push ? args.slice(1) : args;

	if (branch === undefined || branch.startsWith("-") || extra.length > 0) {
		console.error(USAGE);

		return 2;
	}

	try {
		return await landBranch(branch, summary, push);
	} catch (error) {
		if (!(error instanceof LandFailed)) throw error;
		console.error(`land: ${error.message}`);

		return 1;
	}
};
