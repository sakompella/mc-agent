import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { checkPodman, unshare } from "../src/launcher.ts";
import { CODE_DIR, KNOWLEDGE_DIR, prepareKnowledge, prepareWiki, WIKI_DIR } from "../src/knowledge.ts";
import { simRuntime } from "./support.ts";

type Files = Record<string, string>;

const tree = (root: string): Files =>
	Object.fromEntries(
		readdirSync(root, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => [join(entry.parentPath, entry.name).slice(root.length + 1), readFileSync(join(entry.parentPath, entry.name), "utf8")]),
	);

const place = (root: string, files: Files): string => {
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(join(root, dirname(path)), { recursive: true });
		writeFileSync(join(root, path), content);
	}

	return root;
};

const scratch = (): string => mkdtempSync(join(tmpdir(), "knowledge-"));

const trees = (paths: readonly string[], minSize: number) =>
	gs.arrays(gs.tuples(gs.sampledFrom(paths), gs.text({ maxSize: 40 })), { minSize, maxSize: 5 }).map((pairs): Files => Object.fromEntries(pairs));

const seeds = trees(["docs/a.md", "docs/d/e/f.md", "docs/g", "code/a.ts", "code/b/c.ts", "code/tsconfig.json"], 0);

test("a seed's docs and code files reach the workspace as they were, whatever the seed holds beside them, and the hash names them alone", () => {
	hegel.test(
		(tc) => {
			const files = tc.draw(seeds);
			const beside = tc.draw(gs.text({ maxSize: 20 }));
			const dirs = [scratch(), scratch(), scratch(), scratch(), scratch()] as const;
			const [seed, seedWithMore, empty, workspace, workspaceWithMore] = dirs;

			try {
				place(seed, files);
				place(seedWithMore, { ...files, "outside.txt": beside });
				const hash = prepareKnowledge(workspace, seed);

				expect(readdirSync(workspace).sort()).toEqual(Object.keys(files).some((path) => path.startsWith(`${CODE_DIR}/`)) ? [CODE_DIR, KNOWLEDGE_DIR] : [KNOWLEDGE_DIR]);
				expect(tree(workspace)).toEqual(files);
				expect(prepareKnowledge(workspaceWithMore, seedWithMore)).toBe(hash);
				expect(prepareKnowledge(empty, null)).toBeNull();
				expect(tree(empty)).toEqual({});
			} finally {
				for (const dir of dirs) rmSync(dir, { recursive: true });
			}
		},
		{ testCases: 40 },
	);
});

test("a seed with any one file changed, added or removed has another hash", () => {
	hegel.test(
		(tc) => {
			const files = tc.draw(trees(["docs/a.md", "docs/d/e/f.md", "code/a.ts", "code/b/c.ts"], 1));
			const path = tc.draw(gs.sampledFrom(Object.keys(files)));
			const edit = tc.draw(gs.sampledFrom(["change", "add", "remove"]));
			const changed = { ...files };

			if (edit === "change") changed[path] = `${files[path]}!`;
			else if (edit === "add") changed["docs/extra.md"] = "";
			else delete changed[path];
			const dirs = [scratch(), scratch(), scratch(), scratch()] as const;

			try {
				const [seed, other, workspace, otherWorkspace] = dirs;

				place(seed, files);
				place(other, changed);
				expect(prepareKnowledge(workspace, seed)).not.toBe(prepareKnowledge(otherWorkspace, other));
			} finally {
				for (const dir of dirs) rmSync(dir, { recursive: true });
			}
		},
		{ testCases: 40 },
	);
});

test("seeds with the same files and different directories have different hashes", () => {
	const seed = scratch();
	const other = scratch();
	const dirs = [scratch(), scratch()];

	try {
		place(seed, { "docs/a.md": "x" });
		place(other, { "docs/a.md": "x" });
		mkdirSync(join(other, "docs", "empty"));

		expect(prepareKnowledge(dirs[0] ?? "", seed)).not.toBe(prepareKnowledge(dirs[1] ?? "", other));
	} finally {
		for (const dir of [seed, other, ...dirs]) rmSync(dir, { recursive: true });
	}
});

test("a missing seed, and a seed holding a symlink, are refused, and the hash is of the bytes copied", () => {
	const seed = scratch();
	const dirs = [scratch(), scratch(), scratch()];

	try {
		place(seed, { "docs/a.md": "x" });
		symlinkSync("/etc/hostname", join(seed, "docs", "link"));

		expect(() => prepareKnowledge(dirs[0] ?? "", join(seed, "nowhere"))).toThrow();
		expect(() => prepareKnowledge(dirs[1] ?? "", seed)).toThrow("neither a file nor a directory");
		rmSync(join(seed, "docs", "link"));
		const hash = prepareKnowledge(dirs[2] ?? "", seed);

		const same = place(scratch(), { "docs/a.md": "x" });
		const sameWorkspace = scratch();

		expect(hash).toBe(prepareKnowledge(sameWorkspace, same));
		rmSync(same, { recursive: true });
		rmSync(sameWorkspace, { recursive: true });
	} finally {
		for (const dir of [seed, ...dirs]) rmSync(dir, { recursive: true });
	}
});

const podman = await checkPodman(process.env);

test.skipIf(podman.isErr())("a seed owned by a subordinate uid, as an earlier run's saved workspace is, seeds a run", async () => {
	const seed = place(scratch(), { "docs/a.ts": "a", "docs/deep/b.md": "b" });
	const asContainerUser = async (...command: string[]) => (await unshare(command)).unwrap();
	const reference = scratch();

	try {
		const expected = prepareKnowledge(reference, seed);

		await asContainerUser("chown", "-R", "1000:1000", seed);
		await asContainerUser("chmod", "-R", "go-rwx", seed);
		const t = await simRuntime({ knowledgeSeed: seed, unshare: (command) => unshare(command) });

		try {
			const { "README.md": readme, "HARNESS.md": harness, ...seeded } = tree(join(t.runtime.layout.workspace, KNOWLEDGE_DIR));

			expect(seeded).toEqual({ "a.ts": "a", "deep/b.md": "b" });
			expect(readme).toBeDefined();
			expect(harness).toBeDefined();
			await t.runtime.stop();
			expect(JSON.parse(readFileSync(t.runtime.layout.manifest, "utf8")).knowledge).toEqual({ seedSha256: expected });
		} finally {
			t.remove();
		}
	} finally {
		await asContainerUser("rm", "-rf", seed);
		rmSync(reference, { recursive: true });
	}
});

test("a wiki is copied to the workspace as it is, its hash names the copied files, and a wiki with a symlink is refused", () => {
	const files = { "README.md": "index", "items/stick.md": "stick", "mechanics/time.md": "day" };
	const [wiki, other, workspace, sameWorkspace, otherWorkspace, refusedWorkspace] = [scratch(), scratch(), scratch(), scratch(), scratch(), scratch()];

	try {
		place(wiki, files);
		place(other, { ...files, "items/stick.md": "a stick" });
		const hash = prepareWiki(workspace, wiki);

		expect(tree(join(workspace, WIKI_DIR))).toEqual(files);
		expect(readdirSync(workspace)).toEqual([WIKI_DIR]);
		expect(prepareWiki(sameWorkspace, wiki)).toBe(hash);
		expect(prepareWiki(otherWorkspace, other)).not.toBe(hash);
		symlinkSync("/etc/passwd", join(wiki, "link"));
		expect(() => prepareWiki(refusedWorkspace, wiki)).toThrow("neither a file nor a directory");
	} finally {
		for (const dir of [wiki, other, workspace, sameWorkspace, otherWorkspace, refusedWorkspace]) rmSync(dir, { recursive: true });
	}
});

test("a run with a wiki has it in /work/wiki, its hash in the manifest and a line about it in README.md and HARNESS.md; a run without has none of these", async () => {
	const files = { "README.md": "index", "items/stick.md": "stick" };
	const wiki = place(scratch(), files);
	const expected = prepareWiki(scratch(), wiki);
	const withWiki = await simRuntime({ wikiDirectory: wiki });
	const without = await simRuntime();

	try {
		expect(tree(join(withWiki.runtime.layout.workspace, WIKI_DIR))).toEqual(files);
		expect(readFileSync(join(withWiki.runtime.layout.workspace, KNOWLEDGE_DIR, "HARNESS.md"), "utf8")).toContain("## Wiki\n");
		expect(readFileSync(join(withWiki.runtime.layout.workspace, KNOWLEDGE_DIR, "README.md"), "utf8").split("\n## ")[0]).toContain("/work/wiki");
		await withWiki.runtime.stop();
		expect(JSON.parse(readFileSync(withWiki.runtime.layout.manifest, "utf8")).knowledge).toEqual({ seedSha256: null, wikiSha256: expected });

		expect(readdirSync(without.runtime.layout.workspace)).not.toContain(WIKI_DIR);
		expect(readFileSync(join(without.runtime.layout.workspace, KNOWLEDGE_DIR, "HARNESS.md"), "utf8")).not.toContain("## Wiki");
		expect(readFileSync(join(without.runtime.layout.workspace, KNOWLEDGE_DIR, "README.md"), "utf8")).not.toContain("/work/wiki");
		await without.runtime.stop();
		expect(JSON.parse(readFileSync(without.runtime.layout.manifest, "utf8")).knowledge).toEqual({ seedSha256: null });
	} finally {
		withWiki.remove();
		without.remove();
		rmSync(wiki, { recursive: true });
	}
});
