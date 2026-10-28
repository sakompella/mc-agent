import { Effect, Schema } from "effect";
import { type DrawRandom, drawRandom } from "./draw-random.ts";

/** Frozen at the python-draws tag. Families had no explicit revision, represented here as 0. */
export const lastPythonRevision = {
	T1: 1,
	T3: 1,
	T4: 1,
	T5: 1,
	T6: 1,
	T7: 2,
	T8: 3,
	T9a: 1,
	T9b: 2,
	T10: 1,
	T11: 2,
	T12: 2,
	early_game: 0,
	cliff_ledge: 0,
};

export type DrawName = keyof typeof lastPythonRevision;

export class RevisionDrawnByPython extends Schema.TaggedError<RevisionDrawnByPython>()("RevisionDrawnByPython", {
	task: Schema.String,
	revision: Schema.Number,
	command: Schema.String,
}) {
	override get message(): string {
		return this.command;
	}
}

const lastByName: ReadonlyMap<string, number> = new Map(Object.entries(lastPythonRevision));

/** The generator of `revision` of `task`, past the revisions Python drew; it drew none of a task it never had. */
export const drawRandomForRevision = (task: string, seed: number, revision: number): Effect.Effect<DrawRandom, RevisionDrawnByPython> => {
	if (!Number.isSafeInteger(revision) || revision < 0) throw new RangeError("revision must be a nonnegative safe integer");
	const last = lastByName.get(task);

	if (last !== undefined && revision <= last) {
		return Effect.fail(
			new RevisionDrawnByPython({
				task,
				revision,
				command: `git worktree add /tmp/python-draws python-draws && python3 /tmp/python-draws/liveeval/python_draws.py ${task} ${seed}`,
			}),
		);
	}

	return Effect.sync(() => drawRandom(task, seed));
};
