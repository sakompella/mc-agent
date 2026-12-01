import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Console, Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { compactionFor } from "../../sandbox/src/compaction.ts";
import { capSummaryShare, type TurnNote } from "./distill/examples.ts";
import { exportRun, type ExportOptions, type RunExport, type RunSkipped } from "./distill/export.ts";
import { leftOut, readRun, type Run } from "./distill/select.ts";
import { tokenStats, turnStats } from "./distill/stats.ts";
import { anthropicWriter } from "./distill/summary.ts";
import { openTokens } from "./distill/tokens.ts";
import { CHECKOUT, fail, runTool } from "./tool.ts";
import { createHash } from "node:crypto";

/** Runs in the order a slice takes them: by the hash of their id, so a slice is a fixed sample across tasks and dates. */
const sliceOrder = (runs: readonly Run[]): Run[] => runs.toSorted((a, b) => createHash("sha256").update(a.id).digest("hex").localeCompare(createHash("sha256").update(b.id).digest("hex")));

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

const command = Command.make(
	"distill-export",
	{
		out: Flag.String("out").pipe(Flag.withDescription("directory for examples.jsonl, turns.jsonl, runs.jsonl and stats.json; keep it out of the repo")),
		summaryCache: Flag.String("summary-cache").pipe(Flag.withDescription("directory of the summaries Claude wrote, by request hash; shared by exports so none is asked for twice")),
		thinking: Flag.Literals("thinking", ["actions", "thinking"]).pipe(
			Flag.withDefault("actions"),
			Flag.withDescription("targets with Claude's thinking in Inkling's thinking channel, or only its words and tool calls"),
		),
		historyThinking: Flag.Boolean("history-thinking").pipe(Flag.withDefault(false), Flag.withDescription("retain earlier assistant thinking in history, as the thinking-preserving proxy does")),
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
			if (flags.summaryShare < 0 || flags.summaryShare > 1) return yield* fail("distill-export", "--summary-share must be between 0 and 1");

			if (flags.unit === "segment" && flags.thinking === "thinking" && !flags.historyThinking)
				return yield* fail("distill-export", "--thinking thinking with --unit segment requires --history-thinking, for the thinking-preserving proxy");

			if (flags.unit === "segment" && flags.historyThinking && flags.thinking === "actions")
				return yield* fail("distill-export", "--history-thinking with --unit segment requires --thinking thinking, because a segment trains whole assistant messages");
			const baseUrl = process.env["ANTHROPIC_BASE_URL"];
			const apiKey = process.env["ANTHROPIC_API_KEY"];

			if (baseUrl === undefined || apiKey === undefined) return yield* fail("distill-export", "ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY must be set (bun --env-file=.env)");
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
			};

			const tokens = openTokens(join(CHECKOUT, "training"));
			const policy = compactionFor(flags.window);
			const writer = anthropicWriter(baseUrl, apiKey, flags.summaryModel, Math.floor(0.8 * policy.reserveTokens), resolve(flags.summaryCache));

			yield* Console.log(`${runs.length} runs with a record, ${chosen.length} selected, exporting ${selected.length}`);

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

				return result?.kind === "exported" ? [result] : [];
			});

			const candidates = exported.flatMap((result) => result.examples);
			const examples = capSummaryShare(candidates, flags.summaryShare);
			const notes: TurnNote[] = exported.flatMap((result) => result.notes);
			const out = resolve(flags.out);

			const stats = {
				options: { ...options, mainModel: flags.mainModel, summaryModel: flags.summaryModel, slice: Option.getOrNull(flags.slice), summaryShare: flags.summaryShare, policy },
				runs: {
					withRecord: runs.length,
					selected: chosen.length,
					exported: exported.length,
					leftOut: Object.fromEntries(
						Map.groupBy(
							[...reasons.values()].flatMap((why) => (why === undefined ? [] : [why.startsWith("main model ") ? "main model" : why])),
							(why) => why,
						)
							.entries()
							.map(([why, list]) => [why, list.length]),
					),
				},
				tails: { deathSpiral: exported.filter((result) => result.tail === "death-spiral").length, stall: exported.filter((result) => result.tail === "stall").length },
				compactions: exported.reduce((sum, result) => sum + result.compactions, 0),
				summaryCalls: exported.reduce((sum, result) => ({ input: sum.input + result.summaries.input, output: sum.output + result.summaries.output, cached: sum.cached + result.summaries.cached }), {
					input: 0,
					output: 0,
					cached: 0,
				}),
				turns: turnStats(notes),
				all: tokenStats(examples),
				byKind: Object.fromEntries(
					Map.groupBy(examples, (example) => example.meta.kind)
						.entries()
						.map(([kind, list]) => [kind, tokenStats(list)]),
				),
			};

			mkdirSync(out, { recursive: true });
			writeFileSync(join(out, "examples.jsonl"), lines(examples));
			writeFileSync(join(out, "turns.jsonl"), lines(notes));
			writeFileSync(join(out, "runs.jsonl"), lines(runs.map((run) => ({ ...run, leftOut: reasons.get(run.id) ?? null, result: outcome(results.get(run.id)) }))));
			writeFileSync(join(out, "stats.json"), `${JSON.stringify(stats, null, 2)}\n`);
			yield* Console.log(JSON.stringify(stats.all));
		}),
).pipe(
	Command.withDescription(
		"Exports recorded runs as Tinker cookbook conversations in the main loop's protocol as Inkling's proxy renders it, each run replayed under Inkling's compaction with summaries Claude writes from the game summary's prompt. Needs the training project (training/) synced.",
	),
);

if (import.meta.main) runTool(Command.run(command, { version: "0.0.0" }));
