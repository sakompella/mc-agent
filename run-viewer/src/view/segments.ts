import type { RunSummary } from "../wire.ts";

/** The list in the order it is shown: each later segment right after its first segment, by index; the rest keep their order. A segment whose first is not in the list stays where it is. */
export const groupSegments = (runs: ReadonlyArray<RunSummary>): ReadonlyArray<RunSummary> => {
	const ids = new Set(runs.map(({ id }) => id));

	const later = Map.groupBy(
		runs.filter(({ segment }) => segment !== null && ids.has(segment.first)),
		({ segment }) => segment?.first,
	);

	return runs.flatMap((run) => (run.segment !== null && ids.has(run.segment.first) ? [] : [run, ...(later.get(run.id) ?? []).toSorted((a, b) => (a.segment?.index ?? 0) - (b.segment?.index ?? 0))]));
};

/** How many segments a run has after its own, from the list. */
export const continuations = (runs: ReadonlyArray<RunSummary>, first: string): number => runs.filter(({ segment }) => segment?.first === first).length;
