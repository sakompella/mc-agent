import type { SplitCount } from "./balance.ts";
import type { Example, TurnNote } from "./examples.ts";
import { quantile } from "./stats.ts";

/**
 * Where an exported run went: a side of the split, `capped` (cut by the task cap), or `untrained` (no trained tokens once summaries were sampled, so neither capped
 * nor split, kept here for its turn notes).
 */
export type Side = "train" | "validation" | "capped" | "untrained";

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

/**
 * The corpus audit, before training: per task the runs exported, left untrained, kept under the task cap and split, the trained tokens and their share before and
 * after the cap; the turns in play that call no tool, of all and of those trained, and those left untrained for giving up, chatting or a false claim; and the trained
 * turns' thinking length; and the validation episodes asked for, possible and held out. With no trained tokens kept there is no share to measure: the shares and whether the task share is met are null, and the audit warns.
 */
export const corpusAudit = (runs: readonly AuditedRun[], asked: { readonly taskShare: number; readonly split: SplitCount }) => {
	const requestedShare = asked.taskShare;
	const kept = runs.filter(split);
	const [before, after] = [trainedOf(runs), trainedOf(kept)];
	const sided = (list: readonly AuditedRun[], side: Side): AuditedRun[] => list.filter((run) => run.side === side);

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

	const over = (limit: number) => Object.entries(tasks).filter(([, row]) => row.trained > limit * after);
	const majority = Object.entries(tasks).filter(([, row]) => row.trained * 2 > after);
	const percent = (trained: number): string => ((100 * trained) / after).toFixed(1);

	const capped = requestedShare < 1;
	const wanted = `${100 * requestedShare}%`;

	const unmet = capped
		? over(requestedShare + SHARE_TOLERANCE).map(
				([task, row]) => `task ${task} keeps ${percent(row.trained)}% of the trained tokens, over the ${wanted} --task-share asked for: the whole runs kept cannot meet it`,
			)
		: [];

	const advice = capped ? "" : "; pass --task-share 0.5 to cap each task at 50% on purpose";
	const empty = after === 0 ? ["no trained tokens are kept, so no task share was measured"] : [];
	const { requested, attainable } = asked.split;
	const short = attainable < requested ? [`${requested} validation episodes asked for, ${attainable} possible: each task keeps one of its episodes for training`] : [];

	const warnings = [...empty, ...short, ...unmet, ...majority.map(([task, row]) => `task ${task} is ${percent(row.trained)}% of the trained tokens (${row.shareBeforeCap} before any cap)${advice}`)];

	return {
		runs: { exported: runs.length, untrained: sided(runs, "untrained").length, kept: kept.length, validation: sided(runs, "validation").length },
		episodes: { kept: episodesOf(kept), validation: { requested, attainable, actual: episodesOf(sided(runs, "validation")) } },
		trained: { beforeCap: before, kept: after },
		tasks,
		turns: turnAudit(notes),
		thinking: thinkingAudit(notes),
		taskShare: { requested: requestedShare, met: after === 0 ? null : !capped || over(requestedShare + SHARE_TOLERANCE).length === 0 },
		warnings,
	};
};

export type CorpusAudit = ReturnType<typeof corpusAudit>;

/** The audit as lines to print: one per task, then the turns and the thinking length. */
export const auditLines = (audit: CorpusAudit): string[] => [
	`runs: ${audit.runs.exported} exported, ${audit.runs.untrained} with no trained tokens, ${audit.runs.kept} kept under the task cap, ${audit.runs.validation} for validation; episodes: ${audit.episodes.kept} kept, ${audit.episodes.validation.actual} for validation (${audit.episodes.validation.requested} asked for); trained tokens ${audit.trained.kept} of ${audit.trained.beforeCap}`,
	"task | exported | untrained | kept | train | validation | examples | trained | share before cap | share | text-only share",
	...Object.entries(audit.tasks).map(([task, row]) =>
		[task, row.exported, row.untrained, row.kept, row.train, row.validation, row.examples, row.trained, row.shareBeforeCap, row.share, row.textOnlyShare].join(" | "),
	),
	`turns in play: ${audit.turns.played}, text-only ${audit.turns.textOnlyShare}; trained ${audit.turns.kept}, text-only ${audit.turns.keptTextOnlyShare}; untrained idle ${audit.turns.idle}, chatter ${audit.turns.chatter}, false claims ${audit.turns.falseClaim}; after a tail ${audit.turns.tail}`,
	`thinking chars of trained turns: none ${audit.thinking.emptyShare}, mean ${audit.thinking.mean}, p10 ${audit.thinking.p10}, p50 ${audit.thinking.p50}, p90 ${audit.thinking.p90}, max ${audit.thinking.max}`,
];
