import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Console, Effect, Option, type Types } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { usage } from "./cli-usage.ts";
import { DEFAULT_LIBRARY, REFINE_MODEL, refineModelLayer } from "./library.ts";
import { entryFile, placeIn, readLibrary, skillFiles } from "./library-files.ts";
import { addHandWritten, harvest, initLibrary, refine } from "./refine.ts";
import type { Edit } from "./refine-judge.ts";
import { jsonText } from "./run-files.ts";
import { CHECKOUT, simCheckReady, skillSimFailures, skillTypeErrors } from "./skill-checks.ts";

/** `liveeval library`: the commands that make, harvest into, refine, add to and check a library (ADR-0050). */

const libraryInit = Command.make("init", { repo: Argument.String("repo").pipe(Argument.withDescription("the library's git repository, made if missing")) }, ({ repo }) =>
	Effect.andThen(initLibrary(resolve(repo)), Console.log(`library ${resolve(repo)} ready`)),
).pipe(Command.withDescription("Makes a directory a library: a git repository with README.md, learnings/, skills/ and the refine log, in a first commit (ADR-0050)."));

const libraryRefine = Command.make(
	"refine",
	{
		repo: Flag.String("library").pipe(Flag.withDescription("the library's git repository")),
		runs: Argument.String("run-dir").pipe(Argument.variadic({ min: 1 }), Argument.withDescription("run directories under logs/runs: a player's run, or a team run's directory")),
		model: Flag.String("model").pipe(Flag.withDefault(REFINE_MODEL.model), Flag.withDescription(`the Claude model on the anthropic route (default ${REFINE_MODEL.model})`)),
		effort: Flag.String("effort").pipe(Flag.withDefault(REFINE_MODEL.effort), Flag.withDescription(`its effort (default ${REFINE_MODEL.effort})`)),
		dryRun: Flag.Boolean("dry-run").pipe(Flag.withDefault(false), Flag.withDescription("print the proposed edits and verdicts without changing the library")),
	},
	(flags) =>
		refine(resolve(flags.repo), flags.runs, { dryRun: flags.dryRun }).pipe(
			Effect.flatMap((refined) => Console.log(jsonText({ commit: refined.commit, runs: refined.runs, kept: refined.kept, verdicts: refined.verdicts }))),
			Effect.provide(refineModelLayer(join(CHECKOUT, ".env"), flags.model, flags.effort)),
		),
).pipe(Command.withDescription("Refines a library from finished runs: a model proposes small edits with evidence, a script checks each, and the accepted ones become one commit (ADR-0050)."));

const libraryHarvest = Command.make(
	"harvest",
	{
		repo: Flag.String("library").pipe(Flag.withDefault(DEFAULT_LIBRARY), Flag.withDescription(`the library's git repository (default ${DEFAULT_LIBRARY})`)),
		runs: Argument.String("run-dir").pipe(Argument.variadic({ min: 1 }), Argument.withDescription("run directories under logs/runs: a player's run, or a team run's directory")),
	},
	(flags) => Effect.flatMap(harvest(resolve(flags.repo), flags.runs), (harvested) => Console.log(jsonText(harvested))),
).pipe(
	Command.withDescription(
		"Keeps what finished runs' agents left for later runs (/work/skills, /work/notes, a team's tools, notes and homes) in a library as candidates, as every run does when it ends (ADR-0050).",
	),
);

const libraryAdd = Command.make(
	"add",
	{
		repo: Flag.String("library").pipe(Flag.withDescription("the library's git repository")),
		path: Argument.String("path").pipe(Argument.withDescription("the file in the library: learnings/NAME.md or skills/NAME.ts")),
		file: Argument.String("file").pipe(Argument.withDescription("a file holding its body: the note, or the program")),
		description: Flag.String("description").pipe(Flag.withDescription("one line: what it is for")),
		run: Flag.String("run").pipe(Flag.optional, Flag.withDescription("a skill's command line, as `bun run /library/skills/NAME.ts ARGS`")),
		prints: Flag.String("prints").pipe(Flag.optional, Flag.withDescription("one line: what a skill prints")),
	},
	(flags) =>
		Effect.gen(function* () {
			const repo = resolve(flags.repo);
			const content = yield* Effect.sync(() => readFileSync(resolve(flags.file), "utf8"));
			const op = readLibrary(repo).some((entry) => entry.path === flags.path) ? "update" : "add";

			const edit: Types.Mutable<Edit> = { op, path: flags.path, description: flags.description, content, evidence: [], reason: "hand-written" };

			if (Option.isSome(flags.run)) edit.run = flags.run.value;

			if (Option.isSome(flags.prints)) edit.prints = flags.prints.value;
			const commit = yield* addHandWritten(repo, edit);

			yield* Console.log(`${op} (hand-written) ${flags.path}: ${commit}`);
		}),
).pipe(Command.withDescription("Adds a hand-written learning or skill to a library, checked as the refine step's edits are but needing no evidence, and marked hand-written (ADR-0050)."));

const libraryCheck = Command.make("check", { repo: Flag.String("library").pipe(Flag.withDescription("the library's git repository")) }, ({ repo }) =>
	Effect.gen(function* () {
		yield* simCheckReady;

		const library = readLibrary(resolve(repo));
		const skills = skillFiles(library);

		const failures = library.flatMap((entry) => {
			if (!entry.path.endsWith(".ts") || entry.retired !== null) return [];
			const place = placeIn(skills, entry.path);
			const errors = skillTypeErrors(entryFile(entry), undefined, place);
			const broken = errors === "" ? skillSimFailures(entryFile(entry), place) : "";

			return errors === "" && broken === "" ? [] : [`${entry.path}\n${errors === "" ? `broken in the game simulator: ${broken}` : errors}`];
		});

		yield* Console.log(failures.length === 0 ? "every current skill type-checks against this checkout's SDK and is not broken in the game simulator" : failures.join("\n\n"));

		if (failures.length > 0) return yield* usage(`${failures.length} skills fail the check`);
	}),
).pipe(
	Command.withDescription(
		"Type-checks every current skill of a library against this checkout's SDK and runs it in the game simulator, as the refine step checks an edit (ADR-0050). Run it after an SDK change.",
	),
);

export const library = Command.make("library", {}, () => usage("name a library command: see library --help")).pipe(
	Command.withDescription('The library of notes and programs a run may start with at /library (ADR-0050, RUNBOOK.md, "Library").'),
	Command.withSubcommands([libraryInit, libraryHarvest, libraryRefine, libraryAdd, libraryCheck]),
);
