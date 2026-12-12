import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Console, Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { compactionFor } from "../../sandbox/src/compaction.ts";
import { type AuditedRun, auditLines, corpusAudit } from "./distill/audit.ts";
import { capTaskShare, splitRuns, taskOf } from "./distill/balance.ts";
import { capSummaryShare, type Example, type TurnNote } from "./distill/examples.ts";
import { exportRun, type ExportOptions, type RunExport, type RunSkipped } from "./distill/export.ts";
import { leftOut, readRun, type Run } from "./distill/select.ts";
import { tokenStats, turnStats } from "./distill/stats.ts";
import { anthropicWriter, type Writer } from "./distill/summary.ts";
import { openTokens } from "./distill/tokens.ts";
import { CHECKOUT, fail, runTool } from "./tool.ts";
import { createHash } from "node:crypto";

/** Runs in the order a slice takes them: by the hash of their id, so a slice is a fixed sample across tasks and dates. */
const sliceOrder = (runs: readonly Run[]): Run[] => runs.toSorted((a, b) => createHash("sha256").update(a.id).digest("hex").localeCompare(createHash("sha256").update(b.id).digest("hex")));

/** A dry run's writer: a dry run replays nothing, so no summary is asked for. */
const noWriter: Writer = () => Promise.reject(new Error("a dry run asks for no summary"));

/** The exported runs, balanced: each with its task, whether the task cap kept it and its side of the split. */
const balance = (exported: readonly (RunExport & { readonly run: Run })[], taskShare: number, validationShare: number, seed: string): AuditedRun[] => {
	const weighed = exported.map((result) => ({
		id: result.run.id,
		task: taskOf(result.run),
		episode: result.run.episode,
		trained: result.examples.reduce((sum, example) => sum + example.meta.trained, 0),
		result,
	}));

	const kept = capTaskShare(weighed, taskShare, seed);

	const validation = splitRuns(
		weighed.filter((run) => kept.has(run.id)),
		validationShare,
		seed,
	);

	return weighed.map(({ id, task, episode, result }) => ({ id, task, episode, kept: kept.has(id), validation: validation.has(id), examples: result.examples, notes: result.notes }));
};

/** Where each run went: `train`, `validation`, `capped` (exported, then cut by the task cap), or null when it was not exported. */
const sideOf = (audited: ReadonlyMap<string, AuditedRun>, id: string): string | null => {
	const run = audited.get(id);

	if (run === undefined) return null;

	if (!run.kept) return "capped";

	return run.validation ? "validation" : "train";
};

/** Exports `runs` `concurrency` at a time; each run's summaries are asked for in order, as each starts from the one before. */
const exportAll = async (
	runs: readonly Run[],
	concurrency: number,
	each: (run: Run) => Promise<RunExport | RunSkipped>,
	report: (run: Run, result: RunExport | RunSkipped) => void,
): Promise<Map<string, RunExport | RunSkipped>> => {
	const results = new Map<string, RunExport | RunSkipped>();
	let next = 0;

	const worker = async (): Promise<void> => {
		for (let run = runs[next++]; run !== undefined; run = runs[next++]) {
			const result = await each(run).catch((error: Error): RunSkipped => ({ kind: "skipped", why: `failed: ${error.message}` }));

			results.set(run.id, result);
			report(run, result);
		}
	};

	await Promise.all(Array.from({ length: concurrency }, worker));

	return results;
};

/** What became of a run in the export: `exported`, why it was skipped, or null when it was not selected. */
const outcome = (result: RunExport | RunSkipped | undefined): string | null => {
	if (result === undefined) return null;

	return result.kind === "skipped" ? result.why : "exported";
};

const lines = (rows: readonly unknown[]): string => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

const between = (value: number, flag: string): string | undefined => (value < 0 || value > 1 ? `${flag} must be between 0 and 1` : undefined);

/** Why the flags cannot run together, or undefined when they can. */
const refusal = (flags: {
	readonly summaryShare: number;
	readonly taskShare: number;
	readonly validationShare: number;
	readonly unit: string;
	readonly thinking: string;
	readonly historyThinking: boolean;
	readonly maskThinking: boolean;
	readonly dryRun: boolean;
	readonly summaryCache: Option.Option<string>;
}): string | undefined => {
	const share = between(flags.summaryShare, "--summary-share") ?? between(flags.taskShare, "--task-share") ?? between(flags.validationShare, "--validation-share");

	if (share !== undefined) return share;

	if (flags.unit === "segment" && flags.thinking === "thinking" && !flags.historyThinking) return "--thinking thinking with --unit segment requires --history-thinking";

	if (flags.historyThinking && flags.thinking !== "thinking") return "--history-thinking requires --thinking thinking";

	if (flags.maskThinking && flags.thinking !== "thinking") return "--mask-thinking requires --thinking thinking";

	return !flags.dryRun && Option.isNone(flags.summaryCache) ? "--summary-cache is needed unless --dry-run" : undefined;
};

const command = Command.make(
	"distill-export",
	{
		out: Flag.String("out").pipe(
			Flag.withDescription("directory for examples.jsonl, train.jsonl, validation.jsonl, turns.jsonl, runs.jsonl and stats.json (with the corpus audit); keep it out of the repo"),
		),
		summaryCache: Flag.String("summary-cache").pipe(
			Flag.optional,
			Flag.withDescription("directory of the summaries Claude wrote, by request hash; shared by exports so none is asked for twice; needed unless --dry-run"),
		),
		dryRun: Flag.Boolean("dry-run").pipe(
			Flag.withDefault(false),
			Flag.withDescription("audit the corpus without compaction: no summary is asked for and no example file is written; turns.jsonl, runs.jsonl and stats.json are"),
		),
		keepIdle: Flag.Boolean("keep-idle").pipe(
			Flag.withDefault(false),
			Flag.withDescription("train text-only turns written while nothing of the agent's ran (replies to stop nudges among them) and turns that only chat"),
		),
		keepFalseClaims: Flag.Boolean("keep-false-claims").pipe(
			Flag.withDefault(false),
			Flag.withDescription("train turns that said in chat a dig, pillar or climb claim the server telemetry contradicts (the failure tags' false_claim)"),
		),
		taskShare: Flag.Finite("task-share").pipe(
			Flag.withDefault(1),
			Flag.withDescription(
				"most fraction of trained tokens from any one task (0 to 1), cut by whole runs in seeded order; the default 1 caps nothing, and the audit warns of a task over half (pass 0.5 to cap)",
			),
		),
		validationShare: Flag.Finite("validation-share").pipe(
			Flag.withDefault(0.1),
			Flag.withDescription("fraction of episodes held out for validation (0 to 1), split per task; a team's players, or a continued run's segments, are one episode"),
		),
		splitSeed: Flag.String("split-seed").pipe(Flag.withDefault("distill-split-v1"), Flag.withDescription("seed of the task cap's and the split's run order")),
		thinking: Flag.Literals("thinking", ["actions", "thinking"]).pipe(
			Flag.withDefault("actions"),
			Flag.withDescription("targets with Claude's thinking in Inkling's thinking channel, or only its words and tool calls"),
		),
		historyThinking: Flag.Boolean("history-thinking").pipe(Flag.withDefault(false), Flag.withDescription("retain earlier assistant thinking in history")),
		maskThinking: Flag.Boolean("mask-thinking").pipe(
			Flag.withDefault(false),
			Flag.withDescription("count thinking as untrained, as train.py's mask_thinking=True weighs it, so trained tokens and task shares count what trains; needs --thinking thinking"),
		),
		unit: Flag.Literals("unit", ["segment", "turn"]).pipe(Flag.withDefault("segment"), Flag.withDescription("one example per segment between compactions, or per turn")),
		jitter: Flag.Int("jitter").pipe(Flag.withDefault(0), Flag.withDescription("the most turns each summary lands after its compaction starts, drawn per compaction from the run id")),
		window: Flag.Int("window").pipe(
			Flag.withDefault(65_536),
			Flag.withDescription("Inkling's input limit, whose compaction thresholds (compactionFor) the runs are replayed under, and an example's most tokens"),
		),
		summaryShare: Flag.Finite("summary-share").pipe(
			Flag.withDefault(0.25),
			Flag.withDescription("maximum fraction of trained tokens from summary-writing examples (0 to 1); all summaries still condition action examples"),
		),
		requireCompletionCheck: Flag.Boolean("require-completion-check").pipe(
			Flag.withDefault(false),
			Flag.withDescription("leave explicit completion claims untrained unless one of the preceding three messages is a successful tool result with game-state fields"),
		),
		keepFlagged: Flag.Boolean("keep-flagged").pipe(Flag.withDefault(false), Flag.withDescription("keep target turns that name something their window lacks")),
		mainModel: Flag.String("main-model").pipe(Flag.withDefault("sonnet"), Flag.withDescription("take runs whose main model's name has this")),
		slice: Flag.Int("slice").pipe(Flag.optional, Flag.withDescription("take only this many selected runs, a fixed sample by run id")),
		summaryModel: Flag.String("summary-model").pipe(Flag.withDefault("claude-sonnet-5-5"), Flag.withDescription("the model that writes the summaries, over ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY")),
		concurrency: Flag.Int("concurrency").pipe(Flag.withDefault(4), Flag.withDescription("runs exported at once")),
		runDirs: Argument.String("run-dir").pipe(Argument.variadic(), Argument.withDescription("evaluator run directories (logs/runs/<id>); default every one under logs/runs")),
	},
	(flags) =>
		Effect.gen(function* () {
			const refused = refusal(flags);

			if (refused !== undefined) return yield* fail("distill-export", refused);
			const baseUrl = process.env["ANTHROPIC_BASE_URL"];
			const apiKey = process.env["ANTHROPIC_API_KEY"];

			if (!flags.dryRun && (baseUrl === undefined || apiKey === undefined)) return yield* fail("distill-export", "ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY must be set (bun --env-file=.env)");
			const runsDir = join(CHECKOUT, "logs", "runs");

			const dirs =
				flags.runDirs.length > 0
					? flags.runDirs.map((dir) => resolve(dir))
					: readdirSync(runsDir)
							.toSorted()
							.map((entry) => join(runsDir, entry));

			const runs = dirs.flatMap((dir) => readRun(dir) ?? []);
			const reasons = new Map(runs.map((run) => [run.id, leftOut(run, flags.mainModel)]));
			const chosen = sliceOrder(runs.filter((run) => reasons.get(run.id) === undefined));
			const selected = Option.match(flags.slice, { onNone: () => chosen, onSome: (count) => chosen.slice(0, count) });

			const options: ExportOptions = {
				thinking: flags.thinking,
				historyThinking: flags.historyThinking,
				unit: flags.unit,
				jitter: flags.jitter,
				window: flags.window,
				keepFlagged: flags.keepFlagged,
				requireCompletionCheck: flags.requireCompletionCheck,
				keepIdle: flags.keepIdle,
				keepFalseClaims: flags.keepFalseClaims,
				maskThinking: flags.maskThinking,
				dryRun: flags.dryRun,
			};

			const tokens = openTokens(join(CHECKOUT, "training"));
			const policy = compactionFor(flags.window);
			const cache = Option.getOrUndefined(flags.summaryCache);

			const writer =
				baseUrl === undefined || apiKey === undefined || cache === undefined ? noWriter : anthropicWriter(baseUrl, apiKey, flags.summaryModel, Math.floor(0.8 * policy.reserveTokens), resolve(cache));

			yield* Console.log(`${runs.length} runs with a record, ${chosen.length} selected, ${flags.dryRun ? "auditing" : "exporting"} ${selected.length}`);

			const results = yield* Effect.promise(() =>
				exportAll(
					selected,
					flags.concurrency,
					(run) => exportRun(run, options, tokens, writer),
					(run, result) => console.log(`${run.id}: ${result.kind === "skipped" ? `skip, ${result.why}` : `${result.examples.length} examples, ${result.compactions} compactions`}`),
				),
			);

			tokens.close();

			const exported = selected.flatMap((run) => {
				const result = results.get(run.id);

				return result?.kind === "exported" ? [{ ...result, run }] : [];
			});

			const sampled = new Set(
				capSummaryShare(
					exported.flatMap((result) => result.examples),
					flags.summaryShare,
				),
			);

			const audited = balance(
				exported.map((result) => ({ ...result, examples: result.examples.filter((example) => sampled.has(example)) })),
				flags.taskShare,
				flags.validationShare,
				flags.splitSeed,
			);

			const side = (validation: boolean): Example[] => audited.flatMap((run) => (run.kept && run.validation === validation ? run.examples : []));
			const [train, validation] = [side(false), side(true)];
			const examples = [...train, ...validation];
			const notes: TurnNote[] = exported.flatMap((result) => result.notes);
			const audit = corpusAudit(audited, flags.taskShare);
			const sides = new Map(audited.map((run) => [run.id, run]));
			const out = resolve(flags.out);
			const replayed = !flags.dryRun;

			const stats = {
				options: {
					...options,
					mainModel: flags.mainModel,
					summaryModel: flags.summaryModel,
					slice: Option.getOrNull(flags.slice),
					summaryShare: flags.summaryShare,
					taskShare: flags.taskShare,
					validationShare: flags.validationShare,
					splitSeed: flags.splitSeed,
					policy,
				},
				runs: {
					withRecord: runs.length,
					selected: chosen.length,
					exported: exported.length,
					claimsUnchecked: exported.filter((result) => result.claimsUnchecked).length,
					leftOut: Object.fromEntries(
						Map.groupBy(
							[...reasons.values()].flatMap((why) => (why === undefined ? [] : [why.startsWith("main model ") ? "main model" : why])),
							(why) => why,
						)
							.entries()
							.map(([why, list]) => [why, list.length]),
					),
				},
				tails: Object.fromEntries(
					Map.groupBy(
						exported.flatMap((result) => result.tail ?? []),
						(why) => why,
					)
						.entries()
						.map(([why, list]) => [why, list.length]),
				),
				compactions: exported.reduce((sum, result) => sum + result.compactions, 0),
				summaryCalls: exported.reduce((sum, result) => ({ input: sum.input + result.summaries.input, output: sum.output + result.summaries.output, cached: sum.cached + result.summaries.cached }), {
					input: 0,
					output: 0,
					cached: 0,
				}),
				turns: turnStats(notes),
				audit,
				all: tokenStats(examples, replayed),
				train: tokenStats(train, replayed),
				validation: tokenStats(validation, replayed),
				byKind: Object.fromEntries(
					Map.groupBy(examples, (example) => example.meta.kind)
						.entries()
						.map(([kind, list]) => [kind, tokenStats(list, replayed)]),
				),
			};

			mkdirSync(out, { recursive: true });

			if (!flags.dryRun) {
				writeFileSync(join(out, "examples.jsonl"), lines(examples));
				writeFileSync(join(out, "train.jsonl"), lines(train));
				writeFileSync(join(out, "validation.jsonl"), lines(validation));
			}

			writeFileSync(join(out, "turns.jsonl"), lines(notes));
			writeFileSync(
				join(out, "runs.jsonl"),
				lines(runs.map((run) => ({ ...run, taskKey: taskOf(run), leftOut: reasons.get(run.id) ?? null, result: outcome(results.get(run.id)), side: sideOf(sides, run.id) }))),
			);
			writeFileSync(join(out, "stats.json"), `${JSON.stringify(stats, null, 2)}\n`);
			yield* Console.log(auditLines(audit).join("\n"));

			for (const warning of audit.warnings) yield* Console.error(`warning: ${warning}`);

			if (stats.runs.claimsUnchecked > 0) yield* Console.error(`warning: ${stats.runs.claimsUnchecked} exported runs had dig claims no server telemetry could check`);
			yield* Console.log(JSON.stringify(stats.all));
		}),
).pipe(
	Command.withDescription(
		"Exports recorded runs as Tinker cookbook conversations in the main loop's protocol as Inkling's proxy renders it, each run replayed under Inkling's compaction with summaries Claude writes from the game summary's prompt, then caps each task's share when --task-share asks, splits train and validation by episode per task, and prints a corpus audit. Needs the training project (training/) synced.",
	),
);

if (import.meta.main) runTool(Command.run(command, { version: "0.0.0" }));
