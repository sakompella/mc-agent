import { type Static, Type } from "typebox";

/** A cleanup step that failed, by its name, and why. */
export const StepFailure = Type.Object({ step: Type.String(), message: Type.String() });

export type StepFailure = Static<typeof StepFailure>;

/** One cleanup step. A step may report failures of its own steps, which keep their names under its own. */
export type Step = { name: string; run: () => Promise<void | readonly StepFailure[]> | void };

/** Runs every step in order, whether or not an earlier one threw, and answers the failures in the order they happened. */
export const runSteps = async (steps: readonly Step[]): Promise<StepFailure[]> => {
	const failures: StepFailure[] = [];

	for (const { name, run } of steps) {
		try {
			for (const inner of (await run()) ?? []) failures.push({ step: `${name}: ${inner.step}`, message: inner.message });
		} catch (error) {
			failures.push({ step: name, message: error instanceof Error ? error.message : String(error) });
		}
	}

	return failures;
};

/** `stop` run once: every later call answers what the first one did. */
export const once = <T>(stop: () => Promise<T>): (() => Promise<T>) => {
	let stopping: Promise<T> | null = null;

	return () => (stopping ??= stop());
};
