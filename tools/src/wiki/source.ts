import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** Where the generator reads the game's data files from: paths like `data/minecraft/recipe/stick.json`, as in the game's jar. */
export interface DataSource {
	/** The text of the file at `path`, or null when there is none. */
	readonly read: (path: string) => string | null;
	/** The paths of all files below the directory `directory`, with no trailing slash. */
	readonly list: (directory: string) => ReadonlyArray<string>;
}

const filesBelow = (root: string, directory: string): string[] =>
	readdirSync(join(root, directory))
		.toSorted()
		.flatMap((entry) => {
			const path = `${directory}/${entry}`;

			return statSync(join(root, path)).isDirectory() ? filesBelow(root, path) : [path];
		});

/** A directory laid out like the game's jar, such as the one `tools/src/game-files.ts` writes. */
export const directorySource = (root: string): DataSource => ({
	read: (path) => (existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : null),
	list: (directory) => (existsSync(join(root, directory)) ? filesBelow(root, directory) : []),
});
