import { readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { Console, Effect, Option, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { serverDirOf } from "@lamo/liveeval/run-files";
import { agentDirOf, mainModelOf, ModelDescription } from "./distill/select.ts";
import { type FailureTag, LIMITS, type TaggedRun, tagRun } from "./distill/tags.ts";
import { CHECKOUT, runTool } from "./tool.ts";

/** The parts of a run record (`run.json`) the tags read. */
const TagRecord = Schema.Struct({
	description: ModelDescription,
	task: Schema.Struct({ id: Schema.String, objective: Schema.String, cap_s: Schema.Number }),
	agent: Schema.Struct({
		models: Schema.Record(Schema.String, Schema.String),
		run_dir: Schema.String,
		switches: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.NullOr(Schema.Union([Schema.Boolean, Schema.Number, Schema.String]))))),
	}),
	files: Schema.optionalKey(Schema.NullOr(Schema.Struct({ trace: Schema.optionalKey(Schema.NullOr(Schema.String)) }))),
	trial: Schema.optionalKey(Schema.Struct({ player: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
	verifier: Schema.optionalKey(
		Schema.NullOr(
			Schema.Struct({
				done: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
				bench: Schema.optionalKey(
					Schema.NullOr(Schema.Struct({ said: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))), team_run: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
				),
			}),
		),
	),
});

const decode = Schema.decodeUnknownOption(TagRecord);

/** What the tags read of the run in `dir`, from its record. */
export const taggedRunOf = (dir: string, record: typeof TagRecord.Type): TaggedRun => ({
	objective: record.task.objective,
	serverDir: serverDirOf(dir, record.verifier?.bench?.team_run ?? undefined),
	player: record.trial?.player ?? undefined,
	teamRun: record.verifier?.bench?.team_run ?? undefined,
	done: record.verifier?.done === true,
	said: record.verifier?.bench?.said === undefined ? undefined : record.verifier.bench.said !== null,
	frames: record.agent.switches?.["frames"] !== false,
	reads: Object.entries(record.agent.switches ?? {}).flatMap(([name, on]) => (on === true ? [name] : [])),
	agentDir: agentDirOf(dir, record),
	capS: record.task.cap_s,
});

const TAGS: readonly FailureTag[] = ["model_errors", "api_misuse", "doc_reread_loop", "slow_turns", "no_answer", "blind_config", "logic_or_spatial", "false_claim", "early_quit"];

const command = Command.make(
	"failure-tags",
	{
		idleTail: Flag.Finite("idle-tail").pipe(
			Flag.withDefault(LIMITS.idleTailMs / 1000),
			Flag.withDescription("seconds of idle tail (no game action, program or heartbeat before the end of play) that tag a run early_quit, at most a third of the task's cap"),
		),
		json: Flag.Boolean("json").pipe(Flag.withDefault(false), Flag.withDescription("print one JSON line per run, with what its tags were decided from, then the counts")),
		runDirs: Argument.String("run-dir").pipe(Argument.variadic(), Argument.withDescription("evaluator run directories (logs/runs/<id>); default every one under logs/runs")),
	},
	(flags) =>
		Effect.gen(function* () {
			const runsDir = join(CHECKOUT, "logs", "runs");

			const dirs =
				flags.runDirs.length > 0
					? flags.runDirs.map((dir) => resolve(dir))
					: readdirSync(runsDir)
							.toSorted()
							.map((entry) => join(runsDir, entry));

			const counts = new Map<FailureTag, number>(TAGS.map((tag) => [tag, 0]));
			let tagged = 0;

			for (const dir of dirs) {
				const found = Option.fromUndefinedOr(Option.getOrUndefined(Option.liftThrowable(() => readFileSync(join(dir, "run.json"), "utf8"))())).pipe(Option.flatMap((text) => decode(JSON.parse(text))));

				if (Option.isNone(found)) {
					yield* Console.log(`${basename(dir)}: skip, no run record an agent played`);
					continue;
				}

				const record = found.value;

				const { tags, evidence } = tagRun(taggedRunOf(dir, record), flags.idleTail * 1000);

				tagged += 1;

				for (const tag of tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
				yield* Console.log(
					flags.json ? JSON.stringify({ run: basename(dir), task: record.task.id, model: mainModelOf(record) ?? null, tags, evidence }) : `${basename(dir)}: ${tags.join(" ") || "-"}`,
				);
			}

			yield* Console.log(JSON.stringify({ runs: tagged, ...Object.fromEntries(counts) }));
		}),
).pipe(
	Command.withDescription(
		"Tags each run's failure modes from its records alone, with no model call: model_errors, api_misuse, doc_reread_loop, slow_turns, no_answer, blind_config, logic_or_spatial, false_claim, early_quit.",
	),
);

if (import.meta.main) runTool(Command.run(command, { version: "0.0.0" }));
