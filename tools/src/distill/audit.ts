import type { Example, TurnNote } from "./examples.ts";
import { quantile } from "./stats.ts";

/** An exported run as the audit counts it: its id, task (`taskOf`), episode (`Run.episode`), side of the split, whether the task cap kept it (`!kept` is capped), its examples and its turn notes. */
export type AuditedRun = {
	readonly id: string;
	readonly task: string;
	readonly episode: string;
	readonly validation: boolean;
	readonly kept: boolean;
	readonly examples: readonly Example[];
	readonly notes: readonly TurnNote[];
};

/** Slack, as a share, for the float error of a cap that lands on exactly the share asked for. */
const SHARE_TOLERANCE = 1e-9;

const share = (part: number, whole: number): number => (whole === 0 ? 0 : Math.round((1000 * part) / whole) / 1000);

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
 * The corpus audit, before training: per task the runs exported, kept under the task cap and split, the trained tokens and their share before and after the cap;
 * the turns in play that call no tool, of all and of those trained, and those left untrained for giving up, chatting or a false claim; and the trained turns' thinking length.
 */
export const corpusAudit = (runs: readonly AuditedRun[], requestedShare = 1) => {
	const kept = runs.filter((run) => run.kept);
	const [before, after] = [trainedOf(runs), trainedOf(kept)];

	const tasks = Object.fromEntries(
		[...Map.groupBy(runs, (run) => run.task).entries()]
			.toSorted(([a], [b]) => a.localeCompare(b))
			.map(([task, list]) => {
				const keptRuns = list.filter((run) => run.kept);

				return [
					task,
					{
						exported: list.length,
						kept: keptRuns.length,
						train: keptRuns.filter((run) => !run.validation).length,
						validation: keptRuns.filter((run) => run.validation).length,
						examples: keptRuns.reduce((total, run) => total + run.examples.length, 0),
						trained: trainedOf(keptRuns),
						shareBeforeCap: share(trainedOf(list), before),
						share: share(trainedOf(keptRuns), after),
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

	const warnings = [...unmet, ...majority.map(([task, row]) => `task ${task} is ${percent(row.trained)}% of the trained tokens (${row.shareBeforeCap} before any cap)${advice}`)];

	return {
		runs: { exported: runs.length, kept: kept.length, validation: kept.filter((run) => run.validation).length },
		episodes: { kept: episodesOf(kept), validation: episodesOf(kept.filter((run) => run.validation)) },
		trained: { beforeCap: before, kept: after },
		tasks,
		turns: turnAudit(notes),
		thinking: thinkingAudit(notes),
		taskShare: { requested: requestedShare, met: !capped || over(requestedShare + SHARE_TOLERANCE).length === 0 },
		warnings,
	};
};

export type CorpusAudit = ReturnType<typeof corpusAudit>;

/** The audit as lines to print: one per task, then the turns and the thinking length. */
export const auditLines = (audit: CorpusAudit): string[] => [
	`runs: ${audit.runs.exported} exported, ${audit.runs.kept} kept under the task cap, ${audit.runs.validation} for validation; episodes: ${audit.episodes.kept} kept, ${audit.episodes.validation} for validation; trained tokens ${audit.trained.kept} of ${audit.trained.beforeCap}`,
	"task | exported | kept | train | validation | examples | trained | share before cap | share | text-only share",
	...Object.entries(audit.tasks).map(([task, row]) =>
		[task, row.exported, row.kept, row.train, row.validation, row.examples, row.trained, row.shareBeforeCap, row.share, row.textOnlyShare].join(" | "),
	),
	`turns in play: ${audit.turns.played}, text-only ${audit.turns.textOnlyShare}; trained ${audit.turns.kept}, text-only ${audit.turns.keptTextOnlyShare}; untrained idle ${audit.turns.idle}, chatter ${audit.turns.chatter}, false claims ${audit.turns.falseClaim}; after a tail ${audit.turns.tail}`,
	`thinking chars of trained turns: none ${audit.thinking.emptyShare}, mean ${audit.thinking.mean}, p10 ${audit.thinking.p10}, p50 ${audit.thinking.p50}, p90 ${audit.thinking.p90}, max ${audit.thinking.max}`,
];
