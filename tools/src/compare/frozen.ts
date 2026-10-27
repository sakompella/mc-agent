import { constants } from "node:fs";
import { access, cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option, Schema } from "effect";
import { type Roots, rootsOf } from "./server.ts";

const Ending = Schema.fromJsonString(Schema.Struct({ endedAt: Schema.optionalKey(Schema.NullOr(Schema.String)) }));

/** A run whose manifest has no end yet: its records still grow while the servers answer. */
const isLive = async (runs: string, id: string): Promise<boolean> => {
	const manifest = await readFile(join(runs, id, "records", "manifest.json"), "utf8").catch(() => undefined);

	return manifest !== undefined && Option.match(Schema.decodeUnknownOption(Ending)(manifest), { onNone: () => false, onSome: (seen) => seen.endedAt == null });
};

/** What a copy can hold: no sockets, and nothing this user cannot read. */
const copyable = async (path: string): Promise<boolean> => {
	const found = await lstat(path);

	if (found.isSocket()) return false;

	return access(path, found.isDirectory() ? constants.R_OK | constants.X_OK : constants.R_OK).then(
		() => true,
		() => false,
	);
};

/** Gives each directory copied from `from` to `to` its source's times back, which `cp` keeps only for files. */
const restoreDirectoryTimes = async (from: string, to: string): Promise<void> => {
	const found = await lstat(to);

	if (!found.isDirectory()) return;

	for (const name of await readdir(to)) await restoreDirectoryTimes(join(from, name), join(to, name));
	const source = await stat(from);
	await utimes(to, source.atimeMs / 1000, source.mtimeMs / 1000);
};

/** A directory of links to each entry of `from`, except the `copied` ones, which are copies with their times kept (the viewer reads a frame's time from its blob's): reflinks where the filesystem has them. */
const mirror = async (from: string, to: string, copied: ReadonlySet<string>): Promise<void> => {
	await mkdir(to, { recursive: true });

	for (const name of await readdir(from).catch(() => [])) {
		if (copied.has(name)) {
			await cp(join(from, name), join(to, name), { recursive: true, mode: constants.COPYFILE_FICLONE, preserveTimestamps: true, filter: copyable });
			await restoreDirectoryTimes(join(from, name), join(to, name));
		} else await symlink(join(from, name), join(to, name));
	}
};

/** The roots of `logs`, with every live run (records and evaluator directory) copied into a scratch root removed with the scope, so both servers read the same records. A root with no live run is read in place. */
export const frozenRoots = (logs: string) =>
	Effect.gen(function* () {
		const roots = rootsOf(logs);
		const ids = yield* Effect.promise(() => readdir(roots.runs).catch(() => []));
		const live = new Set(yield* Effect.promise(async () => (await Promise.all(ids.map(async (id) => ((await isLive(roots.runs, id)) ? [id] : [])))).flat()));

		if (live.size === 0) return { roots, live };

		const scratch = yield* Effect.acquireRelease(
			Effect.promise(() => mkdtemp(join(tmpdir(), "compare-frozen-"))),
			(made) => Effect.promise(() => rm(made, { recursive: true, force: true })),
		);

		const frozen: Roots = rootsOf(scratch);

		yield* Effect.promise(async () => {
			await mirror(roots.runs, frozen.runs, live);
			await mirror(roots.evals, frozen.evals, live);

			for (const kept of ["papercuts", "run-summaries"]) await symlink(join(logs, kept), join(scratch, kept));
		});

		return { roots: frozen, live };
	});
