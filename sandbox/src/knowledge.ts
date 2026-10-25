import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The agent's own folders in its workspace: `/work/skills` and `/work/wiki`. */
export const KNOWLEDGE_DIRS = ["skills", "wiki"] as const;

const filesBelow = (root: string, dir: string): string[] =>
	readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);

		if (entry.isDirectory()) return filesBelow(root, path);

		if (!entry.isFile()) throw new Error(`${join(root, path)} is neither a file nor a directory`);

		return [path];
	});

/**
 * Makes the knowledge folders in `workspace`, empty or copied from the same-named folders of `seed`. Answers the sha256 of the seed's files, their paths and contents, or null for empty folders.
 * Throws on a seed holding anything but files and directories.
 */
export const prepareKnowledge = (workspace: string, seed: string | null): string | null => {
	for (const name of KNOWLEDGE_DIRS) mkdirSync(join(workspace, name), { mode: 0o700 });

	if (seed === null) return null;
	const present = KNOWLEDGE_DIRS.filter((name) => existsSync(join(seed, name)) && lstatSync(join(seed, name)).isDirectory());
	const files = present.flatMap((name) => filesBelow(seed, name)).sort();
	const hash = new Bun.CryptoHasher("sha256");

	for (const path of files) {
		const content = readFileSync(join(seed, path));

		hash.update(`${path}\0${content.byteLength}\0`).update(content);
	}

	for (const name of present) cpSync(join(seed, name), join(workspace, name), { recursive: true });

	return hash.digest("hex");
};
