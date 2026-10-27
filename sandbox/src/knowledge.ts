import { lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { copyTree } from "./copy-tree.ts";

/** The folder of the agent's workspace a seed fills: `/work/docs`. */
export const KNOWLEDGE_DIR = "docs";

const entriesBelow = (root: string, dir: string): string[] =>
	readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);

		return [path, ...(entry.isDirectory() ? entriesBelow(root, path) : [])];
	});

/** The sha256 of the directories and files of the knowledge folder in `workspace`: their paths, and each file's length and bytes. */
const digest = (workspace: string): string => {
	const hash = new Bun.CryptoHasher("sha256");

	for (const path of [KNOWLEDGE_DIR, ...entriesBelow(workspace, KNOWLEDGE_DIR)].sort()) {
		if (lstatSync(join(workspace, path)).isDirectory()) {
			hash.update(`dir\0${path}\0`);
		} else {
			const content = readFileSync(join(workspace, path));

			hash.update(`file\0${path}\0${content.byteLength}\0`).update(content);
		}
	}

	return hash.digest("hex");
};

/**
 * Makes the knowledge folder in `workspace`: empty for a null `seed`, answering null; else copied from the same-named folder of the directory `seed` (empty if it has none),
 * answering the sha256 of what was copied, read back from the copy. Throws on a seed holding anything but directories and regular files.
 * Seeding runs through `podman unshare` (`bun knowledge.ts SEED WORKSPACE` prints the hash as JSON), since an earlier run's saved workspace belongs to a subordinate uid.
 */
export const prepareKnowledge = (workspace: string, seed: string | null): string | null => {
	lstatSync(seed ?? workspace);
	const into = join(workspace, KNOWLEDGE_DIR);

	if (seed === null || !readdirSync(seed).includes(KNOWLEDGE_DIR)) {
		mkdirSync(into, { mode: 0o700 });
	} else {
		const skipped = copyTree(join(seed, KNOWLEDGE_DIR), into);

		if (skipped.length > 0) throw new Error(`the seed's ${KNOWLEDGE_DIR} holds what is neither a file nor a directory: ${skipped.join(", ")}`);
	}

	return seed === null ? null : digest(workspace);
};

if (import.meta.main) {
	const [seed = "", workspace = ""] = process.argv.slice(2);

	process.stdout.write(JSON.stringify(prepareKnowledge(workspace, seed)));
}
