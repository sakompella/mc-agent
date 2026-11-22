import { lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { copyTree } from "./copy-tree.ts";

/** The folder of the agent's workspace that holds its notes: `/work/docs`. */
export const KNOWLEDGE_DIR = "docs";

/** The folder of the agent's workspace that holds its programs: `/work/code`. */
export const CODE_DIR = "code";

/** The folder of the agent's workspace that holds the game wiki, when the run has one: `/work/wiki`. */
export const WIKI_DIR = "wiki";

/** Where `tools/src/wiki.ts` writes the game wiki, and where a run spec's `agent.wiki: true` reads it from. */
export const DEFAULT_WIKI_DIRECTORY = join(homedir(), "lamo", "wiki", "1.21.11");

/**
 * The sentence that tells an agent of a run with the wiki where it is: the system prompts end their workspace paragraph with it, and `/work/docs/README.md` carries it before its first section.
 * `wiki` first, then what it is, then the cases for reading it.
 */
export const WIKI_POINTER = "The wiki at /work/wiki has a page per game id. Look up an item to craft or smelt it, a block to mine it, a mob to fight or hunt it; /work/wiki/README.md has the layout.";

/** The folders of a workspace a seed fills. */
export const SEEDED_DIRS = [KNOWLEDGE_DIR, CODE_DIR] as const;

const entriesBelow = (root: string, dir: string): string[] =>
	readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);

		return [path, ...(entry.isDirectory() ? entriesBelow(root, path) : [])];
	});

/** The sha256 of the directories and files of the folders `directories` of `workspace` that exist: their paths, and each file's length and bytes. */
const digest = (workspace: string, directories: readonly string[]): string => {
	const hash = new Bun.CryptoHasher("sha256");

	for (const path of directories
		.filter((name) => readdirSync(workspace).includes(name))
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

	return seed === null ? null : digest(workspace, SEEDED_DIRS);
};

/**
 * Copies the generated game wiki `wiki`, a directory, into `workspace` as `wiki`, answering the sha256 of what was copied (paths, lengths and bytes, read back from the copy).
 * Throws on a wiki holding anything but directories and regular files, or a missing one. Run through `podman unshare` like `prepareKnowledge`: `bun knowledge.ts --wiki WIKI WORKSPACE` prints the hash as JSON.
 */
export const prepareWiki = (workspace: string, wiki: string): string => {
	lstatSync(wiki);
	const skipped = copyTree(wiki, join(workspace, WIKI_DIR));

	if (skipped.length > 0) throw new Error(`the wiki holds what is neither a file nor a directory: ${skipped.join(", ")}`);

	return digest(workspace, [WIKI_DIR]);
};

if (import.meta.main) {
	const [first = "", second = "", third = ""] = process.argv.slice(2);

	process.stdout.write(JSON.stringify(first === "--wiki" ? prepareWiki(third, second) : prepareKnowledge(second, first)));
}
