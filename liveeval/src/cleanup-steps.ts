import { Cause, Effect, Exit, Schema } from "effect";

/** A cleanup step that failed. Every step is attempted; the recovery records stay until the state they name is restored. */
export interface CleanupFailure {
	readonly step: string;
	readonly reason: string;
}

export class PartialCleanup extends Schema.TaggedError<PartialCleanup>()("PartialCleanup", { failures: Schema.Array(Schema.Struct({ step: Schema.String, reason: Schema.String })) }) {
	override get message(): string {
		return `Partial cleanup: ${this.failures.map(({ step, reason }) => `${step}: ${reason}`).join("; ")}`;
	}
}

export const reasonOf = (cause: Cause.Cause<unknown>): string => {
	const error = Cause.squash(cause);

	return error instanceof Error ? error.message : String(error);
};

/** A named cleanup step, attempted whatever became of the steps before it. */
export type Step<R> = readonly [name: string, step: Effect.Effect<unknown, unknown, R>];

/** Runs every step and answers the ones that failed, defects included. */
export const attemptAll = <R>(steps: ReadonlyArray<Step<R>>): Effect.Effect<ReadonlyArray<CleanupFailure>, never, R> =>
	Effect.map(
		Effect.forEach(steps, ([step, effect]) => Effect.map(Effect.exit(effect), (exit) => (Exit.isFailure(exit) ? [{ step, reason: reasonOf(exit.cause) }] : []))),
		(failures) => failures.flat(),
	);
