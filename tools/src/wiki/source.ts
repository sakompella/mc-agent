import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Zip } from "../zip.ts";

/** Where the generator reads the game's data files from: paths like `data/minecraft/recipe/stick.json`, as in the server jar. */
export interface DataSource {
	/** The text of the file at `path`, or null when there is none. */
	readonly read: (path: string) => string | null;
	/** The paths of all files below the directory `directory`, with no trailing slash. */
	readonly list: (directory: string) => ReadonlyArray<string>;
}

/** The vanilla server jar (Mojang's own, the inner jar of the bundler the server cache holds). */
export const jarSource = (jarPath: string): DataSource => {
	const bundle = Zip.read(readFileSync(jarPath));
	const innerName = bundle.names.find((name) => /^META-INF\/versions\/[^/]+\/server-[^/]+\.jar$/.test(name));
	const jar = innerName === undefined ? bundle : Zip.read(bundle.file(innerName));

	return {
		read: (path) => (jar.has(path) ? jar.file(path).toString("utf8") : null),
		list: (directory) => jar.names.filter((name) => name.startsWith(`${directory}/`)),
	};
};

const filesBelow = (root: string, directory: string): string[] =>
	readdirSync(join(root, directory)).flatMap((entry) => {
		const path = `${directory}/${entry}`;

		return statSync(join(root, path)).isDirectory() ? filesBelow(root, path) : [path];
	});

/** A directory laid out like the jar. */
export const directorySource = (root: string): DataSource => ({
	read: (path) => (existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : null),
	list: (directory) => (existsSync(join(root, directory)) ? filesBelow(root, directory) : []),
});
