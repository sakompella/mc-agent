import { createHash } from "node:crypto";

/** What balancing needs of an exported run: its id, its task (`taskOf`) and its trained tokens. */
export type Weighed = { readonly id: string; readonly task: string; readonly trained: number };

/**
 * The task a run counts toward: its task id, and for a free play run the first words of its objective too, as every free play run on one template shares one
 * task id (`free/T3` holds dig-and-pillar runs and soak runs alike).
 */
export const taskOf = (run: { readonly task: string; readonly objective: string }): string => {
	if (!run.task.startsWith("free/")) return run.task;
	const words = run.objective.toLowerCase().match(/[a-z0-9]+/g) ?? [];

	return `${run.task}:${words.slice(0, 4).join("-")}`;
};

/** Runs in a fixed order drawn from `seed`: by the hash of the seed and each run's id. */
export const seededOrder = <T extends { readonly id: string }>(runs: readonly T[], seed: string): T[] => {
	const key = (run: T): string => createHash("sha256").update(`${seed}:${run.id}`).digest("hex");

	return runs.toSorted((a, b) => key(a).localeCompare(key(b)));
};

const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);

/**
 * The most trained tokens one task may keep so that no task has more than `share` of the total: the largest `c` with `c = share × Σ min(task, c)`. With too few
 * tasks for the share (share × tasks ≤ 1) no such cap exists above 0, and every task is cut to the smallest one's tokens instead. Infinite when nothing needs a cap.
 */
export const taskCap = (totals: readonly number[], share: number): number => {
	const largest = Math.max(0, ...totals);
	const over = (cap: number): number => share * sum(totals.map((total) => Math.min(total, cap))) - cap;

	if (share >= 1 || totals.length < 2 || over(largest) >= 0) return Number.POSITIVE_INFINITY;

	if (share * totals.length <= 1) return Math.min(...totals);
	let [low, high] = [0, largest];

	for (let step = 0; step < 60; step++) {
		const middle = (low + high) / 2;

		if (over(middle) >= 0) low = middle;
		else high = middle;
	}

	return low;
};

/**
 * The runs kept under a cap on each task's share of trained tokens (`taskCap`): a task over the cap keeps its runs in seeded order while they fit under it, so the
 * cut is whole runs and the same corpus and seed always keep the same ones. A corpus of one task is not capped.
 */
export const capTaskShare = (runs: readonly Weighed[], share: number, seed: string): Set<string> => {
	const byTask = Map.groupBy(runs, (run) => run.task);

	const cap = taskCap(
		[...byTask.values()].map((list) => sum(list.map((run) => run.trained))),
		share,
	);

	return new Set(
		[...byTask.values()].flatMap((list) => {
			let kept = 0;

			return seededOrder(list, seed).flatMap((run) => {
				if (kept + run.trained > cap) return [];
				kept += run.trained;

				return [run.id];
			});
		}),
	);
};

/**
 * The validation runs of a split that keeps each task's share of runs: `share` of all runs, rounded, held out, each task giving its proportional part (largest
 * remainders first, never every run of a task) in seeded order. A run's examples all go to one side.
 */
export const splitRuns = (runs: readonly { readonly id: string; readonly task: string }[], share: number, seed: string): Set<string> => {
	const byTask = [...Map.groupBy(runs, (run) => run.task).entries()].toSorted(([a], [b]) => a.localeCompare(b));
	const wanted = Math.round(share * runs.length);
	const exact = byTask.map(([, list]) => share * list.length);
	const parts = exact.map(Math.floor);
	const spare = byTask.map((_, index) => index).toSorted((a, b) => (exact[b] ?? 0) - (parts[b] ?? 0) - ((exact[a] ?? 0) - (parts[a] ?? 0)) || a - b);

	for (const index of spare.slice(0, Math.max(0, wanted - sum(parts)))) parts[index] = (parts[index] ?? 0) + 1;

	return new Set(
		byTask.flatMap(([, list], index) =>
			seededOrder(list, seed)
				.slice(0, Math.min(parts[index] ?? 0, list.length - 1))
				.map((run) => run.id),
		),
	);
};
