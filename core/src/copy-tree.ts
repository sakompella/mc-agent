import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Copies the directories and regular files below the directory `from` into `to`, which must not exist yet, and returns the paths below `from` it skipped:
 * symlinks, FIFOs, sockets and devices. It never follows a symlink and never opens anything but a regular file, so it is safe on a tree someone else writes.
 * A `from` that is not itself a directory (a symlink to one included) is skipped whole: `to` is not made, and the answer is `["."]`.
 * New directories are mode 0700 and new files 0600.
 */
export const copyTree = (from: string, to: string): string[] => {
	const skipped: string[] = [];

	const copy = (source: string, target: string, path: string): void => {
		const stat = lstatSync(source);

		if (stat.isDirectory()) {
			mkdirSync(target, { mode: 0o700 });

			for (const name of readdirSync(source)) copy(join(source, name), join(target, name), join(path, name));

			return;
		}

		if (!stat.isFile() || path === ".") {
			skipped.push(path);

			return;
		}

		const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

		try {
			if (fstatSync(fd).isFile()) writeFileSync(target, readFileSync(fd), { mode: 0o600 });
			else skipped.push(path);
		} finally {
			closeSync(fd);
		}
	};

	copy(from, to, ".");

	return skipped;
};
