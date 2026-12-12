import type { SplitCount } from "./balance.ts";
import type { Example, TurnNote } from "./examples.ts";
import { quantile } from "./stats.ts";

/**
 * Where an exported run went: a side of the split, `capped` (cut by the task cap), `untrained` (no trained tokens once summaries were sampled, so neither capped
 * nor split, kept here for its turn notes), or `trimmed` (split, then left with no trained tokens when its side's summaries were trimmed to their share).
 */
export type Side = "train" | "validation" | "capped" | "untrained" | "trimmed";

/** An exported run as the audit counts it: its id, task (`taskOf`), episode (`Run.episode`), where it went, its examples and its turn notes. */
export type AuditedRun = {
	readonly id: string;
	readonly task: string;
	readonly episode: string;
	readonly side: Side;
	readonly examples: readonly Example[];
	readonly notes: readonly TurnNote[];
};

/** Whether the run is in the train or validation file. */
const split = (run: AuditedRun): boolean => run.side === "train" || run.side === "validation";

/** Slack, as a share, for the float error of a cap that lands on exactly the share asked for. */
const SHARE_TOLERANCE = 1e-9;

const share = (part: number, whole: number): number => (whole === 0 ? 0 : Math.round((1000 * part) / whole) / 1000);

/** A share of trained tokens, or null when there are none to share. */
const tokenShare = (part: number, whole: number): number | null => (whole === 0 ? null : share(part, whole));

const episodesOf = (runs: readonly AuditedRun[]): number => new Set(runs.map((run) => run.episode)).size;

const trainedOf = (runs: readonly AuditedRun[]): number => runs.reduce((total, run) => total + run.examples.reduce((sum, example) => sum + example.meta.trained, 0), 0);

/** Target turns in play (before any tail), and how many of them called no tool, of all and of those trained. */
const turnAudit = (notes: readonly TurnNote[]) => {
	const played = notes.filter((note) => note.fate !== "tail");
	const kept = played.filter((note) => note.fate === "kept");

	return {
		played: played.length,
		textOnlyShare: share(played.filter((note) => note.textOnly).length, played.length),
		kept: kept.length,
		keptTextOnlyShare: share(kept.filter((note) => note.textOnly).length, kept.length),
		idle: played.filter((note) => note.fate === "idle").length,
		chatter: played.filter((note) => note.fate === "chatter").length,
		falseClaim: played.filter((note) => note.fate === "false-claim").length,
		tail: notes.length - played.length,
	};
};

/** The thinking length of trained turns, in characters: how many have none, and the percentiles. */
const thinkingAudit = (notes: readonly TurnNote[]) => {
	const chars = notes.flatMap((note) => (note.fate === "kept" ? [note.thinking] : [])).toSorted((a, b) => a - b);

	return {
		turns: chars.length,
		emptyShare: share(chars.filter((count) => count === 0).length, chars.length),
		mean: Math.round(chars.reduce((total, count) => total + count, 0) / Math.max(1, chars.length)),
		p10: quantile(chars, 0.1),
		p50: quantile(chars, 0.5),
		p90: quantile(chars, 0.9),
		max: chars.at(-1) ?? 0,
	};
};

/** Each task's trained tokens in `runs`, by task. */
const taskTotals = (runs: readonly AuditedRun[]) =>
	[...Map.groupBy(runs, (run) => run.task).entries()].map(([task, list]) => ({ task, trained: trainedOf(list) })).toSorted((a, b) => a.task.localeCompare(b.task));

/** The tasks over `limit` of the trained tokens of `runs`, with their share in percent. */
const overShare = (runs: readonly AuditedRun[], limit: number) => {
	const total = trainedOf(runs);

	return taskTotals(runs).flatMap(({ task, trained }) => (trained > limit * total ? [{ task, percent: ((100 * trained) / total).toFixed(1) }] : []));
};

const summaryTrainedOf = (runs: readonly AuditedRun[]): number =>
	runs.reduce((total, run) => total + run.examples.reduce((sum, example) => sum + (example.meta.kind === "summary" ? example.meta.trained : 0), 0), 0);

/** What one output file trains: its runs and episodes, its trained tokens, and the shares of them from summary writing and from each task. */
const fileAudit = (runs: readonly AuditedRun[]) => {
	const trained = trainedOf(runs);

	return {
		runs: runs.length,
		episodes: episodesOf(runs),
		trained,
		summaryShare: tokenShare(summaryTrainedOf(runs), trained),
		taskShares: Object.fromEntries(taskTotals(runs).map((total) => [total.task, tokenShare(total.trained, trained)])),
	};
};

/** What the audit checks the corpus against: the most share of any one task's and of summary writing's trained tokens, and the validation episodes asked for and possible. */
export type Asked = { readonly taskShare: number; readonly summaryShare: number; readonly split: SplitCount };

/** The warnings of a task's share over what was asked for, of summary writing's over its share in either file or both, and of fewer validation episodes than asked for. */
const shareWarnings = (
	files: { readonly train: readonly AuditedRun[]; readonly validation: readonly AuditedRun[] },
	asked: Asked,
	heldOut: number,
	beforeCap: (task: string) => number | null,
): string[] => {
	const all = [...files.train, ...files.validation];
	const capped = asked.taskShare < 1;
	const advice = capped ? "" : "; pass --task-share 0.5 to cap each task at 50% on purpose";
	const wanted = `${100 * asked.taskShare}%`;
	const { requested, attainable } = asked.split;

	const outputs = [
		{ name: "train.jsonl", runs: files.train },
		{ name: "validation.jsonl", runs: files.validation },
		{ name: "both files", runs: all },
	];

	return [
		...(trainedOf(all) === 0 ? ["no trained tokens are kept, so no task share was measured"] : []),
		...(heldOut < requested ? [`${requested} validation episodes asked for, ${heldOut} held out: ${attainable} possible, as each task keeps one of its episodes for training`] : []),
		...(capped
			? overShare(all, asked.taskShare + SHARE_TOLERANCE).map(
					({ task, percent }) => `task ${task} keeps ${percent}% of the trained tokens, over the ${wanted} --task-share asked for: the whole runs kept cannot meet it`,
				)
			: []),
		...overShare(all, 0.5).map(({ task, percent }) => `task ${task} is ${percent}% of the trained tokens (${beforeCap(task)} before any cap)${advice}`),
		...outputs.flatMap(({ name, runs }) =>
			summaryTrainedOf(runs) > (asked.summaryShare + SHARE_TOLERANCE) * trainedOf(runs) ? [`summary writing is over the --summary-share of ${asked.summaryShare} in ${name}`] : [],
		),
	];
};

/**
 * The corpus audit of the runs as they are written, before training: per task the runs exported, left untrained, kept under the task cap and split, emptied by the
 * summary trim, the trained tokens and their share before and after the cap; for the train file, the validation file and both, the runs, episodes and trained tokens
 * and the shares of summary writing and of each task; the turns in play that call no tool, of all and of those trained, and those left untrained for giving up,
 * chatting or a false claim; the trained turns' thinking length; and the validation episodes asked for, possible and held out. With no trained tokens there is no
 * share to measure: the shares, and whether the task share is met, are null, and the audit warns.
 */
export const corpusAudit = (runs: readonly AuditedRun[], asked: Asked) => {
	const kept = runs.filter(split);
	const [before, after] = [trainedOf(runs), trainedOf(kept)];
	const sided = (list: readonly AuditedRun[], side: Side): AuditedRun[] => list.filter((run) => run.side === side);
	const files = { train: sided(runs, "train"), validation: sided(runs, "validation") };

	const tasks = Object.fromEntries(
		[...Map.groupBy(runs, (run) => run.task).entries()]
			.toSorted(([a], [b]) => a.localeCompare(b))
			.map(([task, list]) => {
				const keptRuns = list.filter(split);

				return [
					task,
					{
						exported: list.length,
						untrained: sided(list, "untrained").length,
						kept: keptRuns.length,
						train: sided(list, "train").length,
						validation: sided(list, "validation").length,
						trimmed: sided(list, "trimmed").length,
						examples: keptRuns.reduce((total, run) => total + run.examples.length, 0),
						trained: trainedOf(keptRuns),
						shareBeforeCap: tokenShare(trainedOf(list), before),
						share: tokenShare(trainedOf(keptRuns), after),
						textOnlyShare: turnAudit(keptRuns.flatMap((run) => run.notes)).textOnlyShare,
					},
				];
			}),
	);

	const notes = kept.flatMap((run) => run.notes);
	const { requested, attainable } = asked.split;
	const heldOut = episodesOf(files.validation);

	return {
		runs: { exported: runs.length, untrained: sided(runs, "untrained").length, kept: kept.length, validation: files.validation.length, trimmed: sided(runs, "trimmed").length },
		episodes: { kept: episodesOf(kept), validation: { requested, attainable, actual: heldOut } },
		trained: { beforeCap: before, kept: after },
		files: { train: fileAudit(files.train), validation: fileAudit(files.validation), all: fileAudit(kept) },
		tasks,
		turns: turnAudit(notes),
		thinking: thinkingAudit(notes),
		taskShare: { requested: asked.taskShare, met: after === 0 ? null : asked.taskShare >= 1 || overShare(kept, asked.taskShare + SHARE_TOLERANCE).length === 0 },
		summaryShare: { requested: asked.summaryShare },
		warnings: shareWarnings(files, asked, heldOut, (task) => tasks[task]?.shareBeforeCap ?? null),
	};
};

export type CorpusAudit = ReturnType<typeof corpusAudit>;

/** The audit as lines to print: one per task, then the turns and the thinking length. */
export const auditLines = (audit: CorpusAudit): string[] => [
	`runs: ${audit.runs.exported} exported, ${audit.runs.untrained} with no trained tokens, ${audit.runs.kept} kept under the task cap, ${audit.runs.validation} for validation, ${audit.runs.trimmed} emptied by the summary trim; episodes: ${audit.episodes.kept} kept, ${audit.episodes.validation.actual} for validation (${audit.episodes.validation.requested} asked for); trained tokens ${audit.trained.kept} of ${audit.trained.beforeCap}`,
	"task | exported | untrained | kept | train | validation | trimmed | examples | trained | share before cap | share | text-only share",
	...Object.entries(audit.tasks).map(([task, row]) =>
		[task, row.exported, row.untrained, row.kept, row.train, row.validation, row.trimmed, row.examples, row.trained, row.shareBeforeCap, row.share, row.textOnlyShare].join(" | "),
	),
	...(["train", "validation", "all"] as const).map((name) => {
		const file = audit.files[name];

		return `${name}: ${file.runs} runs, ${file.episodes} episodes, trained tokens ${file.trained}, summary share ${file.summaryShare}`;
	}),
	`turns in play: ${audit.turns.played}, text-only ${audit.turns.textOnlyShare}; trained ${audit.turns.kept}, text-only ${audit.turns.keptTextOnlyShare}; untrained idle ${audit.turns.idle}, chatter ${audit.turns.chatter}, false claims ${audit.turns.falseClaim}; after a tail ${audit.turns.tail}`,
	`thinking chars of trained turns: none ${audit.thinking.emptyShare}, mean ${audit.thinking.mean}, p10 ${audit.thinking.p10}, p50 ${audit.thinking.p50}, p90 ${audit.thinking.p90}, max ${audit.thinking.max}`,
];
