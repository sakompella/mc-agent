import { rmdirSync } from "node:fs";
import { dirname } from "node:path";
import { Effect, FileSystem, Schema } from "effect";

/** A run directory that exists already: a run id names one attempt, so another attempt under it is refused, not written over the first. */
export class RunDirTaken extends Schema.TaggedError<RunDirTaken>()("RunDirTaken", { dir: Schema.String }) {
	override get message(): string {
		return `${this.dir} exists already: a run directory holds one attempt`;
	}
}

/**
 * Makes each of `dirs`, none of which may exist yet, with their parents, before the attempt writes anything in them. When one cannot be made (it exists, say), the
 * directories this call made, still empty, are removed again and nothing else is touched.
 */
export const reserveRunDirs = (dirs: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const made: Array<string> = [];

		const reserve = Effect.forEach(
			dirs,
			(dir) =>
				Effect.gen(function* () {
					yield* fs.makeDirectory(dirname(dir), { recursive: true });
					yield* fs.makeDirectory(dir).pipe(Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.fail(new RunDirTaken({ dir }))));
					made.push(dir);
				}),
			{ discard: true },
		);

		yield* reserve.pipe(Effect.onError(() => Effect.forEach(made, (dir) => Effect.ignore(Effect.try(() => rmdirSync(dir))), { discard: true })));
	});
