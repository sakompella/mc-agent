import { mkdirSync } from "node:fs";
import { Result } from "better-result";

/** A library a run starts with: a git repository on the host and the branch, tag or commit of it to export. */
export type RunLibrary = { readonly repo: string; readonly ref: string };

/** What a run gets of the library's repository (ADR-0050): its index and the notes and programs; the refine step's own files stay on the host. */
export const RUN_LIBRARY_PATHS = ["README.md", "learnings", "skills"] as const;

const git = (repo: string, args: readonly string[]): Result<Uint8Array, Error> => {
	const ran = Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });

	return ran.exitCode === 0 ? Result.ok(ran.stdout) : Result.err(new Error(`git ${args.join(" ")} in ${repo}: ${ran.stderr.toString().trim()}`));
};

/**
 * Exports the library at `ref` (a branch, tag or commit) of the git repository `repo` into the new directory `dir`: `RUN_LIBRARY_PATHS` as the commit has them, readable by every user,
 * since the containers' user is another uid on the host. Answers the commit's full sha, which the manifest records, so runs compare only with runs of the same library.
 */
export const exportRunLibrary = (repo: string, ref: string, dir: string): Result<string, Error> =>
	git(repo, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).andThen((out) => {
		const commit = out.toString().trim();

		return git(repo, ["ls-tree", "--name-only", commit]).andThen((names) => {
			const present = new Set(names.toString().split("\n"));
			const paths = RUN_LIBRARY_PATHS.filter((path) => present.has(path));

			mkdirSync(dir, { recursive: true, mode: 0o755 });

			if (paths.length === 0) return Result.ok(commit);

			return git(repo, ["archive", "--format=tar", commit, "--", ...paths]).andThen((tar) => {
				const unpacked = Bun.spawnSync(["tar", "-x", "-C", dir], { stdin: tar, stderr: "pipe" });
				const opened = unpacked.exitCode === 0 ? Bun.spawnSync(["chmod", "-R", "a+rX,go-w", dir], { stderr: "pipe" }) : unpacked;

				return opened.exitCode === 0 ? Result.ok(commit) : Result.err(new Error(`cannot unpack the library ${commit} into ${dir}: ${opened.stderr.toString().trim()}`));
			});
		});
	});
