import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { KNOWLEDGE_DIR } from "../src/knowledge.ts";
import { subagentPrompt, systemPrompt } from "../src/main-loop/prompts.ts";
import { exportRunLibrary } from "../src/run-library.ts";
import { simRuntime } from "./support.ts";

const git = (repo: string, ...args: string[]): string => {
	const ran = Bun.spawnSync(["git", "-C", repo, "-c", "user.name=test", "-c", "user.email=test@example.test", ...args], { stderr: "pipe" });

	if (ran.exitCode !== 0) throw new Error(ran.stderr.toString());

	return ran.stdout.toString().trim();
};

/** A library repository with one commit of `files`. */
const repoWith = (files: Record<string, string>): string => {
	const repo = mkdtempSync(join(tmpdir(), "library-"));

	git(repo, "init", "-q", "-b", "main");
	commit(repo, files);

	return repo;
};

const commit = (repo: string, files: Record<string, string>): string => {
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(join(repo, dirname(path)), { recursive: true });
		writeFileSync(join(repo, path), content);
	}

	git(repo, "add", "-A");
	git(repo, "commit", "-q", "-m", "files");

	return git(repo, "rev-parse", "HEAD");
};

const filesIn = (root: string): string[] =>
	readdirSync(root, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
		.sort();

test("a run gets the index, learnings and skills of the library at the commit its ref named, readable by everyone, and none of the refine step's files or candidates", () => {
	const repo = repoWith({ "README.md": "# index\n", "learnings/a.md": "a\n", "skills/b.ts": "b\n", "refine/history.jsonl": "{}\n", "candidates/run-1/notes/c.md": "c\n" });
	const first = git(repo, "rev-parse", "HEAD");
	const out = mkdtempSync(join(tmpdir(), "library-out-"));

	try {
		commit(repo, { "learnings/c.md": "later\n" });

		expect(exportRunLibrary(repo, first, join(out, "pinned")).unwrap()).toBe(first);
		expect(filesIn(join(out, "pinned"))).toEqual(["README.md", "learnings/a.md", "skills/b.ts"]);
		expect(statSync(join(out, "pinned", "learnings", "a.md")).mode & 0o044).toBe(0o044);

		expect(exportRunLibrary(repo, "main", join(out, "branch")).unwrap()).toBe(git(repo, "rev-parse", "main"));
		expect(filesIn(join(out, "branch"))).toContain("learnings/c.md");

		expect(exportRunLibrary(repo, "no-such-ref", join(out, "bad")).isErr()).toBe(true);
		expect(exportRunLibrary(join(out, "not-a-repo"), "HEAD", join(out, "bad2")).isErr()).toBe(true);
	} finally {
		rmSync(repo, { recursive: true, force: true });
		rmSync(out, { recursive: true, force: true });
	}
});

test("a run with a library records its commit and says what /library is in HARNESS.md; a run without one describes itself as before; both start with empty /work/skills and /work/notes", async () => {
	const repo = repoWith({ "README.md": "# index\n", "learnings/a.md": "a\n" });
	const commitSha = git(repo, "rev-parse", "HEAD");

	try {
		for (const library of [{ repo, ref: "HEAD" }, undefined]) {
			const t = await simRuntime(library === undefined ? {} : { library });

			try {
				const harness = readFileSync(join(t.runtime.layout.workspace, KNOWLEDGE_DIR, "HARNESS.md"), "utf8");
				const kept = ["skills", "notes"].map((dir) => readdirSync(join(t.runtime.layout.workspace, dir)));

				await t.runtime.stop();
				const { knowledge } = JSON.parse(readFileSync(t.runtime.layout.manifest, "utf8"));

				expect(knowledge).toEqual(library === undefined ? { seedSha256: null } : { seedSha256: null, libraryCommit: commitSha });
				expect(harness.includes("## The library")).toBe(library !== undefined);
				expect(existsSync(join(t.runtime.layout.runLibrary, "learnings", "a.md"))).toBe(library !== undefined);
				expect(kept).toEqual([[], []]);
			} finally {
				t.remove();
			}
		}
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("the prompts name /library only for a run that has a library", () => {
	expect(systemPrompt("p", undefined, { library: true })).toContain("/library/README.md lists them.");
	expect(subagentPrompt("p", { library: true })).toContain("/library/README.md lists them.");
	expect(systemPrompt("p")).not.toContain("/library");
	expect(subagentPrompt("p")).not.toContain("/library");
	expect(systemPrompt("p")).not.toContain("/work/skills");
	expect(subagentPrompt("p")).not.toContain("/work/skills");
});

test("the prompts tell a run to get as far as it can when the objective is out of reach, and say what carries over to later runs only with a library", () => {
	const reach = "If the objective is out of reach, get as far toward it as you can";

	for (const prompt of [systemPrompt("p"), subagentPrompt("p")]) expect(prompt).toContain(`${reach}.`);

	for (const prompt of [systemPrompt("p", undefined, { library: true }), subagentPrompt("p", { library: true })])
		expect(prompt).toContain(`${reach}; what you learn and the programs you write in /work/skills can carry over to later runs.`);
});
