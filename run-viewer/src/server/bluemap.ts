import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { GameSet } from "@lamo/tools/site";

/** The one map each set's BlueMap renders (server/plugin-config/BlueMap/maps/arena.conf). */
const MAP = "arena";

/** A set's BlueMap map directory, for a set whose server runs on this host (no `MC_SERVER_SSH`); the viewer only reads it. */
export const mapDirOf = (set: GameSet, repo: string): string | undefined => (set.serverSsh === undefined ? join(set.serverDir || repo, "server", "bluemap", "web", "maps", MAP) : undefined);

const isInside = (root: string, path: string): boolean => {
	const below = relative(root, path);

	return below === "" || (!below.startsWith(`..${sep}`) && below !== ".." && !below.startsWith(sep));
};

/** A file of a set's map. A symlink anywhere below the map's directory is refused, so no file outside it is served. */
export const mapFile = (root: string, file: string): Uint8Array | undefined => {
	let path = root;

	for (const part of file.split("/")) {
		path = join(path, part);

		if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true) return undefined;
	}

	try {
		return lstatSync(path).isFile() && isInside(realpathSync(root), realpathSync(path)) ? readFileSync(path) : undefined;
	} catch {
		return undefined;
	}
};
