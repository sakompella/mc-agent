import { createHash } from "node:crypto";
import { capSummaryShare, type Example, type TurnNote } from "./examples.ts";

/**
 * Where an exported run went: a side of the split, `capped` (cut by the task cap), `untrained` (no trained tokens once summaries were sampled, so neither capped
 * nor split, kept here for its turn notes), or `trimmed` (split, then left with no trained tokens when its side's summaries were trimmed to their share).
 */
export type Side = "train" | "validation" | "capped" | "untrained" | "trimmed";

/**
 * An exported run as the audit counts it: its id, task (`taskOf`), episode (`Run.episode`), where it went, its trained tokens after the first summary sample (what
 * the task cap weighed), its examples as written and its turn notes.
 */
export type AuditedRun = {
	readonly id: string;
	readonly task: string;
	readonly episode: string;
	readonly side: Side;
	readonly trainedBeforeCap: number;
	readonly examples: readonly Example[];
	readonly notes: readonly TurnNote[];
};

/** What the task cap needs of an exported run: its id, its task (`taskOf`) and its trained tokens, more than none. */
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

/** Distinct sums `fullest` tracks at most before it merges neighbours, so that a long list of runs stays cheap. */
const SUM_LIMIT = 4096;

/** The sums reached, each bucket of `width` tokens keeping only its largest. */
const thinned = (reached: ReadonlyMap<number, bigint>, width: number): Map<number, bigint> => {
	const buckets = new Map<number, readonly [number, bigint]>();

	for (const entry of [...reached].toSorted(([a], [b]) => a - b)) buckets.set(Math.floor(entry[0] / width), entry);

	return new Map(buckets.values());
};

/** Whether subset `a` of the runs, as a bit mask over their places in the list, comes before `b` of the same sum: at the lowest place where they differ, it has the run. */
const earlier = (a: bigint, b: bigint): boolean => {
	const differing = a ^ b;

	return (a & differing & -differing) !== 0n;
};

/**
 * The runs of one task whose tokens add up to the most that fits under `cap`, and among subsets of that total the one whose places in the list are lexicographically
 * earliest. Exact while at most `SUM_LIMIT` distinct sums are reached; past that, sums within cap/`SUM_LIMIT` tokens of each other
 * merge into the larger, so the total is a bounded best fit that can fall short of the maximum.
 */
const fullest = (runs: readonly Weighed[], cap: number): Weighed[] => {
	if (cap === Number.POSITIVE_INFINITY) return [...runs];
	let reached = new Map<number, bigint>([[0, 0n]]);

	for (const [index, run] of runs.entries()) {
		const next = new Map(reached);

		for (const [total, chosen] of reached) {
			const [sumWith, withRun] = [total + run.trained, chosen | (1n << BigInt(index))];
			const rival = next.get(sumWith);

			if (sumWith <= cap && (rival === undefined || earlier(withRun, rival))) next.set(sumWith, withRun);
		}

		reached = next.size > SUM_LIMIT ? thinned(next, cap / SUM_LIMIT) : next;
	}

	const chosen = reached.get(Math.max(...reached.keys())) ?? 0n;

	return runs.filter((_, index) => (chosen >> BigInt(index)) % 2n === 1n);
};

type Retained = ReadonlyMap<string, readonly Weighed[]>;

const totalOf = (list: readonly Weighed[]): number => sum(list.map((run) => run.trained));

const totalsOf = (retained: Retained): number[] => [...retained.values()].map(totalOf);

const idsOf = (retained: Retained): Set<string> => new Set([...retained.values()].flatMap((list) => list.map((run) => run.id)));

/** Each task cut, from all its runs, to the cap that `taskCap` finds for the totals `retained` has. */
const trimmed = (all: Retained, retained: Retained, share: number): Retained => {
	const cap = taskCap(totalsOf(retained), share);

	return new Map([...all].map(([task, list]) => [task, fullest(list, cap)]));
};

const emptied = (retained: Retained): number => totalsOf(retained).filter((total) => total === 0).length;

/**
 * The runs kept under a cap on each task's share of trained tokens (`taskCap`). A task over the cap keeps the whole runs that add up to the most under it (`fullest`,
 * the earlier in seeded order on a tie), so the same corpus and seed always keep the same ones. The shares that count are those of the tokens kept, and a task that
 * cannot fill its cap with whole runs leaves the others over their share, so the cut is checked against the totals kept and repeated: the cap of the totals kept,
 * applied to each task's original runs, until no task is over its share. When whole runs cannot meet the share, or the cut that would meet it empties a task, the
 * first cut stands and the audit reports the share it leaves (`corpusAudit`). A corpus of one task is not capped.
 */
export const capTaskShare = (runs: readonly Weighed[], share: number, seed: string): Set<string> => {
	const all: Retained = new Map([...Map.groupBy(runs, (run) => run.task)].map(([task, list]) => [task, seededOrder(list, seed)]));
	const first = trimmed(all, all, share);

	const settle = (retained: Retained): Retained => {
		if (taskCap(totalsOf(retained), share) === Number.POSITIVE_INFINITY) return retained;
		const next = trimmed(all, retained, share);

		return emptied(next) > emptied(first) || sum(totalsOf(next)) >= sum(totalsOf(retained)) ? first : settle(next);
	};

	return idsOf(settle(first));
};

/** What the split needs of a run: its id, its task and its episode (`Run.episode`). */
export type Splittable = { readonly id: string; readonly task: string; readonly episode: string };

/** How many validation episodes a split asked for (`share` of all, rounded) and how many it could hold out, as each task keeps one for training. */
export type SplitCount = { readonly requested: number; readonly attainable: number };

/**
 * How many episodes each task of `sizes` episodes holds out for `share`: never every episode of a task, so each holds out at most all but one. The rounded total, as
 * far as that room allows, is shared out from each task's proportional part rounded down, then a seat at a time to the task with room whose part is furthest below
 * its proportional one (the first task on a tie).
 */
const apportion = (sizes: readonly number[], share: number) => {
	const room = sizes.map((size) => Math.max(0, size - 1));
	const exact = sizes.map((size) => share * size);
	const parts = exact.map((part, index) => Math.min(Math.floor(part), room[index] ?? 0));
	const requested = Math.round(share * sum(sizes));
	const attainable = Math.min(requested, sum(room));
	const deficit = (index: number): number => (exact[index] ?? 0) - (parts[index] ?? 0);

	while (sum(parts) < attainable) {
		const next = parts.flatMap((part, index) => (part < (room[index] ?? 0) ? [index] : [])).toSorted((a, b) => deficit(b) - deficit(a) || a - b)[0] ?? 0;

		parts[next] = (parts[next] ?? 0) + 1;
	}

	return { parts, count: { requested, attainable } satisfies SplitCount };
};

/**
 * The validation runs of a split that keeps each task's share of episodes, and how many episodes it asked for and could hold out: each task holds out its part
 * (`apportion`) of its episodes in seeded order, and every run of an episode goes to the episode's side, so teammates and the segments of a continued run are never
 * split apart. A run's examples all go to one side.
 */
export const splitRuns = (runs: readonly Splittable[], share: number, seed: string) => {
	const byTask = [...Map.groupBy(runs, (run) => run.task).entries()]
		.toSorted(([a], [b]) => a.localeCompare(b))
		.map(([, list]) => [...Map.groupBy(list, (run) => run.episode).entries()].map(([id, members]) => ({ id, members })));

	const { parts, count } = apportion(
		byTask.map((episodes) => episodes.length),
		share,
	);

	const validation = new Set(
		byTask.flatMap((episodes, index) =>
			seededOrder(episodes, seed)
				.slice(0, parts[index] ?? 0)
				.flatMap((episode) => episode.members.map((run) => run.id)),
		),
	);

	return { validation, count };
};

/** An exported run as the corpus is chosen from it: its id, task (`taskOf`), episode (`Run.episode`), examples and turn notes. */
export type Exported = Splittable & { readonly examples: readonly Example[]; readonly notes: readonly TurnNote[] };

/** How the corpus is chosen: the most share of summary-writing and of any one task's trained tokens, the share of episodes held out, and the seed of both cuts. */
export type Choice = { readonly summaryShare: number; readonly taskShare: number; readonly validationShare: number; readonly seed: string };

const trainedIn = (examples: readonly Example[]): number => sum(examples.map((example) => example.meta.trained));

/**
 * Where each exported run goes, and the validation episodes asked for and attainable (`splitRuns`). Summary-writing examples are sampled to their share
 * (`capSummaryShare`); a run with no trained tokens left is `untrained`, kept for the audit but neither capped nor split; the others are cut to the task share
 * (`capTaskShare`) and split by episode (`splitRuns`). Each side's summaries are then sampled again to their share of that side's tokens, as the cut and the split
 * change what the first sample measured against; a run left with no trained tokens is `trimmed`, in neither file.
 */
export const chooseCorpus = (exported: readonly Exported[], choice: Choice) => {
	const sampled = new Set(
		capSummaryShare(
			exported.flatMap((run) => run.examples),
			choice.summaryShare,
		),
	);

	const weighed = exported.map((run) => {
		const examples = run.examples.filter((example) => sampled.has(example));

		return { ...run, examples, trained: trainedIn(examples) };
	});

	const trained = weighed.filter((run) => run.trained > 0);
	const kept = capTaskShare(trained, choice.taskShare, choice.seed);

	const split = splitRuns(
		trained.filter((run) => kept.has(run.id)),
		choice.validationShare,
		choice.seed,
	);

	const sideOf = (run: (typeof weighed)[number]): Side => {
		if (run.trained === 0) return "untrained";

		if (!kept.has(run.id)) return "capped";

		return split.validation.has(run.id) ? "validation" : "train";
	};

	const sided = weighed.map((run) => ({ ...run, side: sideOf(run) }));

	const trimmed = (side: Side): Set<Example> =>
		new Set(
			capSummaryShare(
				sided.flatMap((run) => (run.side === side ? run.examples : [])),
				choice.summaryShare,
			),
		);

	const files = { train: trimmed("train"), validation: trimmed("validation") };

	const runs = sided.map((run): AuditedRun => {
		const file = run.side === "train" || run.side === "validation" ? files[run.side] : undefined;
		const examples = file === undefined ? run.examples : run.examples.filter((example) => file.has(example));
		const side = file !== undefined && trainedIn(examples) === 0 ? "trimmed" : run.side;

		return { id: run.id, task: run.task, episode: run.episode, side, trainedBeforeCap: run.trained, examples, notes: run.notes };
	});

	return { runs, split: split.count };
};
