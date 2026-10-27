import { lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { copyTree } from "./copy-tree.ts";

/** The folder of the agent's workspace that holds its notes: `/work/docs`. */
export const KNOWLEDGE_DIR = "docs";

/** The folder of the agent's workspace that holds its programs: `/work/code`. */
export const CODE_DIR = "code";

/** The folders of a workspace a seed fills. */
export const SEEDED_DIRS = [KNOWLEDGE_DIR, CODE_DIR] as const;

const entriesBelow = (root: string, dir: string): string[] =>
	readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);

		return [path, ...(entry.isDirectory() ? entriesBelow(root, path) : [])];
	});

/** The sha256 of the directories and files of the seeded folders in `workspace`: their paths, and each file's length and bytes. */
const digest = (workspace: string): string => {
	const hash = new Bun.CryptoHasher("sha256");

	for (const path of SEEDED_DIRS.filter((name) => readdirSync(workspace).includes(name))
		.flatMap((name) => [name, ...entriesBelow(workspace, name)])
		.sort()) {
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
 * Makes the seeded folders in `workspace`: for a null `seed` an empty `docs`, answering null; else each copied from the same-named folder of the directory `seed`,
 * `docs` empty and `code` absent where the seed has none, answering the sha256 of what was copied, read back from the copy. Throws on a seed holding anything but directories and regular files.
 * Seeding runs through `podman unshare` (`bun knowledge.ts SEED WORKSPACE` prints the hash as JSON), since an earlier run's saved workspace belongs to a subordinate uid.
 */
export const prepareKnowledge = (workspace: string, seed: string | null): string | null => {
	lstatSync(seed ?? workspace);
	const present = seed === null ? [] : readdirSync(seed);

	for (const name of SEEDED_DIRS) {
		if (seed !== null && present.includes(name)) {
			const skipped = copyTree(join(seed, name), join(workspace, name));

			if (skipped.length > 0) throw new Error(`the seed's ${name} holds what is neither a file nor a directory: ${skipped.join(", ")}`);
		} else if (name === KNOWLEDGE_DIR) {
			mkdirSync(join(workspace, name), { mode: 0o700 });
		}
	}

	return seed === null ? null : digest(workspace);
};

if (import.meta.main) {
	const [seed = "", workspace = ""] = process.argv.slice(2);

	process.stdout.write(JSON.stringify(prepareKnowledge(workspace, seed)));
}
