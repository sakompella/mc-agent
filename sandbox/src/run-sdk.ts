import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { Result } from "better-result";

export const SDK_SOURCE = resolve(import.meta.dir, "..", "..", "mcsdk");

/** Where under the runs root the SDK library bundles are kept, shared by the runs. */
export const LIBRARY_STORE = ".sdk-libraries";

/** Makes a tree readable by every user, since the container user is a subordinate uid, and keeps what was executable (the SDK's commands) executable. */
const openToAll = (path: string): void => {
	const stat = statSync(path);
	const directory = stat.isDirectory();

	chmodSync(path, directory || (stat.mode & 0o100) !== 0 ? 0o755 : 0o644);

	if (directory) for (const entry of readdirSync(path)) openToAll(join(path, entry));
};

/** The libraries in a `node_modules` directory, scoped ones included, by name, with the version each package file names. */
const librariesIn = (dir: string): Record<string, string> =>
	Object.fromEntries(
		readdirSync(dir)
			.filter((name) => !name.startsWith("."))
			.flatMap((name) => (name.startsWith("@") ? readdirSync(join(dir, name)).map((scoped) => `${name}/${scoped}`) : [name]))
			.map((name): [string, string] => [name, JSON.parse(readFileSync(join(dir, name, "package.json"), "utf8")).version]),
	);

/** The SDK's vendored libraries as `bun install --frozen-lockfile` put them in its `node_modules`, the hidden entries left out: what the sandbox mounts as `/node_modules`. */
const SDK_LIBRARIES = join(SDK_SOURCE, "node_modules");

/** The libraries one bundle holds: where it is, the sha256 of its content, and each library's version. */
export type LibraryBundle = { path: string; sha256: string; libraries: Record<string, string> };

/** Every file under `dir` that a bundle keeps, by its path relative to `dir`, in a fixed order. */
const bundledFiles = (dir: string): string[] =>
	readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() || entry.isSymbolicLink())
		.map((entry) => relative(dir, join(entry.parentPath, entry.name)))
		.filter((path) => !path.split("/").some((part) => part.startsWith(".")))
		.sort();

/** The sha256 of the files under `dir`: each one's path, whether it is executable, and its bytes, or a symlink's target. */
const contentSha256 = (dir: string): string => {
	const hash = new Bun.CryptoHasher("sha256");

	for (const path of bundledFiles(dir)) {
		const at = join(dir, path);
		const link = lstatSync(at).isSymbolicLink();

		hash.update(`${path}\0${link ? "l" : (statSync(at).mode & 0o100) !== 0 ? "x" : "f"}\0`);
		hash.update(link ? readlinkSync(at) : readFileSync(at));
		hash.update("\0");
	}

	return hash.digest("hex");
};

/**
 * The SDK's libraries as one bundle under `store`, named by the sha256 of its content, made once and shared read-only by every run that uses the same libraries.
 * The bundle has an empty `mcsdk` directory, where the run's SDK is mounted over it. Checks that each dependency is there at the version the SDK's package file pins.
 */
export const libraryBundle = (store: string): LibraryBundle => {
	const libraries = librariesIn(SDK_LIBRARIES);
	const pinned: Record<string, string> = JSON.parse(readFileSync(join(SDK_SOURCE, "package.json"), "utf8")).dependencies;
	const missing = Object.entries(pinned).filter(([name, version]) => libraries[name] !== version);

	if (missing.length > 0) throw new Error(`mcsdk's ${missing.map(([name, version]) => `${name} ${version}`).join(", ")} is not installed; run bun install --frozen-lockfile in mcsdk`);
	const sha256 = contentSha256(SDK_LIBRARIES);
	const path = join(store, sha256);

	if (!existsSync(path)) {
		const making = join(store, `.${sha256}.${process.pid}`);

		mkdirSync(store, { recursive: true, mode: 0o755 });

		for (const file of bundledFiles(SDK_LIBRARIES)) cpSync(join(SDK_LIBRARIES, file), join(making, file), { verbatimSymlinks: true });
		mkdirSync(join(making, "mcsdk"));
		openToAll(making);
		renameOrDrop(making, path);
	}

	return { path, sha256, libraries };
};

/** Moves `from` to `to`, or removes it when another run made `to` first. */
const renameOrDrop = (from: string, to: string): void => {
	const moved = Result.try(() => renameSync(from, to));

	if (moved.isErr()) rmSync(from, { recursive: true, force: true });

	if (!existsSync(to)) throw moved.isErr() ? moved.error : new Error(`${to} is missing`);
};

/** The run's `src/porcelain.ts` with `porcelain` off: `mcsdk` without `bot`, in its type and its value. */
const WITHOUT_BOT = `import type { Mcsdk } from "./public.ts";

/** What \`mcsdk\` exposes of the SDK: all but \`bot\`, which this run has off. */
export const exposed = ({ bot: _bot, ...sdk }: Mcsdk): Omit<Mcsdk, "bot"> => Object.freeze(sdk);
`;

/** Copies the SDK's package file, readme and sources into `to`, the run's own SDK that the sandbox mounts as `/node_modules/mcsdk`; without `porcelain`, one that has no `bot`. */
export const copySdk = (to: string, porcelain: boolean): void => {
	cpSync(SDK_SOURCE, to, { recursive: true, filter: (from) => from !== SDK_LIBRARIES });

	if (!porcelain) writeFileSync(join(to, "src", "porcelain.ts"), WITHOUT_BOT);
	openToAll(to);
};
