import { lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { copyTree } from "./copy-tree.ts";

/** The agent's own folders in its workspace: `/work/skills` and `/work/wiki`. */
export const KNOWLEDGE_DIRS = ["skills", "wiki"] as const;

const entriesBelow = (root: string, dir: string): string[] =>
	readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);

		return [path, ...(entry.isDirectory() ? entriesBelow(root, path) : [])];
	});

/** The sha256 of the directories and files of the knowledge folders in `workspace`: their paths, and each file's length and bytes. */
const digest = (workspace: string): string => {
	const hash = new Bun.CryptoHasher("sha256");

	for (const path of KNOWLEDGE_DIRS.flatMap((name) => [name, ...entriesBelow(workspace, name)]).sort()) {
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
 * Makes the knowledge folders in `workspace`: empty for a null `seed`, answering null; else copied from the same-named folders of the directory `seed` (a missing one starts empty),
 * answering the sha256 of what was copied, read back from the copy. Throws on a seed holding anything but directories and regular files.
 * Seeding runs through `podman unshare` (`bun knowledge.ts SEED WORKSPACE` prints the hash as JSON), since an earlier run's saved workspace belongs to a subordinate uid.
 */
export const prepareKnowledge = (workspace: string, seed: string | null): string | null => {
	lstatSync(seed ?? workspace);

	for (const name of KNOWLEDGE_DIRS) {
		if (seed === null) {
			mkdirSync(join(workspace, name), { mode: 0o700 });

			continue;
		}

		const present = readdirSync(seed).includes(name);
		const skipped = present ? copyTree(join(seed, name), join(workspace, name)) : [];

		if (skipped.length > 0) throw new Error(`the seed's ${name} holds what is neither a file nor a directory: ${skipped.join(", ")}`);

		if (!present) mkdirSync(join(workspace, name), { mode: 0o700 });
	}

	return seed === null ? null : digest(workspace);
};

if (import.meta.main) {
	const [seed = "", workspace = ""] = process.argv.slice(2);

	process.stdout.write(JSON.stringify(prepareKnowledge(workspace, seed)));
}
