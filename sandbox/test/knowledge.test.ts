import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { KNOWLEDGE_DIRS, prepareKnowledge } from "../src/knowledge.ts";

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

const seeds = trees(["skills/a.ts", "skills/b/c.ts", "wiki/a.md", "wiki/d/e/f.md", "wiki/g"], 0);

test("a seed's skills and wiki files reach the workspace as they were, whatever the seed holds beside them, and the hash names them alone", () => {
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

				expect(KNOWLEDGE_DIRS.every((name) => readdirSync(workspace).includes(name))).toBe(true);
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
			const files = tc.draw(trees(["skills/a.ts", "skills/b/c.ts", "wiki/a.md", "wiki/d/e/f.md"], 1));
			const path = tc.draw(gs.sampledFrom(Object.keys(files)));
			const edit = tc.draw(gs.sampledFrom(["change", "add", "remove"]));
			const changed = { ...files };

			if (edit === "change") changed[path] = `${files[path]}!`;
			else if (edit === "add") changed["wiki/extra.md"] = "";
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
