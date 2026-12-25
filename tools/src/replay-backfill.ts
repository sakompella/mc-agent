import { basename, join, resolve } from "node:path";
import { fieldOf, isFields } from "@lamo/core/json";
import { parseJson } from "@lamo/core/python-json";
import { replaySources, runReplay, type RunReplay } from "@lamo/liveeval/replays";
import { jsonText } from "@lamo/liveeval/run-files";
import { writeAtomic } from "@lamo/liveeval/world-backup";
import { Console, Effect, FileSystem, Option, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { Sets } from "./site.ts";
import { CHECKOUT, runTool } from "./tool.ts";

const RECORD = "run.json";

/** What a replay is cut from in a run record: its player, its set and its window, from the record's start to its end (so a cut may end with the move back to the lobby); only a scored one has `recordings`. */
const ScoredRun = Schema.Struct({
	outcome: Schema.String,
	trial: Schema.Struct({ player: Schema.String, set: Schema.String, started_at: Schema.String, ended_at: Schema.String }),
	recordings: Schema.optionalKey(Schema.Struct({ replay: Schema.optionalKey(Schema.Unknown) })),
});

export const scoredRun = Schema.decodeUnknownOption(ScoredRun);

/**
 * `run.json` with `recordings.replay` added and nothing else changed, as liveeval writes it (`jsonText`, two-space indent). Undefined when the file would not
 * come back byte for byte from that writer (a hand edit, another writer), so adding the field could change something else.
 */
export const withReplay = (content: string, replay: RunReplay): string | undefined => {
	const record = parseJson(content);
	const recordings = fieldOf(record, "recordings");

	if (!isFields(record) || !isFields(recordings) || `${jsonText(record, 2)}\n` !== content) return undefined;

	return `${jsonText({ ...record, recordings: { ...recordings, replay: { ...replay } } }, 2)}\n`;
};

/** One run: its replay cut from the spool of its server's set (MC_PLAYER_OF for a team member's set) and named in its record. Answers the run's summary line, none for a run the options leave out. */
export const backfill = (root: string, runDir: string, options: { readonly dryRun: boolean; readonly since: number; readonly set: string | undefined }) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const sets = yield* Sets;
		const id = basename(runDir);
		const content = yield* fs.readFileString(join(runDir, RECORD));
		const found = scoredRun(parseJson(content));

		if (Option.isNone(found)) return `${id}: skip, run.json has no trial or recordings`;

		const { outcome, trial, recordings } = found.value;
		const window = { start: Date.parse(trial.started_at), end: Date.parse(trial.ended_at) };

		if (window.start < options.since) return undefined;

		if (outcome !== "scored") return `${id}: skip, ${outcome}`;

		const serverName = (yield* sets.settings(trial.set)).get("MC_PLAYER_OF") ?? trial.set;

		if (options.set !== undefined && options.set !== trial.set && options.set !== serverName) return undefined;

		if (recordings?.replay !== undefined) return `${id}: skip, has recordings.replay`;

		if (yield* fs.exists(join(runDir, "replays", "backfill.json"))) return `${id}: skip, has replays/backfill.json`;

		const server = yield* sets.named(serverName);

		if (server.replayPort === undefined) return `${id}: skip, set ${serverName} records no replays`;

		const connections = yield* Effect.promise(() => replaySources(root, server, trial.player, window));

		if (connections.length === 0) return `${id}: skip, no connection of ${trial.player} in the window`;

		const names = (files: ReadonlyArray<string>): string => files.map((source) => basename(source)).join(", ");

		if (options.dryRun) return `${id}: would cut ${trial.player} on ${serverName} from ${names(connections.flat())}`;

		const replay = yield* runReplay(root, server, trial.player, window, runDir);

		if (replay === undefined) return `${id}: skip, no record of ${trial.player} in the window`;

		const from = names(replay.sources);
		const updated = withReplay(content, replay);

		if (updated === undefined) {
			yield* writeAtomic(join(runDir, "replays", "backfill.json"), `${JSON.stringify({ replay }, null, 2)}\n`);

			return `${id}: cut ${replay.file} (${replay.bytes} bytes) from ${from}; run.json is not liveeval's writing, so the record is in replays/backfill.json`;
		}

		yield* writeAtomic(join(runDir, RECORD), updated);

		return `${id}: cut ${replay.file} (${replay.bytes} bytes) from ${from}; recordings.replay added to run.json`;
	}).pipe(Effect.catch((error) => Effect.succeed(`${basename(runDir)}: skip, ${error.message}`)));

const command = Command.make(
	"replay-backfill",
	{
		since: Flag.String("since").pipe(Flag.optional, Flag.withDescription("only runs that started at or after this ISO time")),
		set: Flag.String("set").pipe(Flag.optional, Flag.withDescription("only runs of this set, or of its server's set")),
		dryRun: Flag.Boolean("dry-run").pipe(Flag.withDefault(false), Flag.withDescription("say what would be cut, write nothing")),
		runDirs: Argument.String("run-dir").pipe(Argument.variadic(), Argument.withDescription("run directories; default every one under logs/runs with a run.json")),
	},
	(flags) =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const runsDir = join(CHECKOUT, "logs", "runs");
			const given = flags.runDirs.map((dir) => resolve(dir));
			const all = given.length > 0 ? given : (yield* fs.readDirectory(runsDir)).toSorted().map((entry) => join(runsDir, entry));
			const dirs = yield* Effect.filter(all, (dir) => fs.exists(join(dir, RECORD)).pipe(Effect.orElseSucceed(() => false)));
			const options = { dryRun: flags.dryRun, since: Option.match(flags.since, { onNone: () => 0, onSome: (iso) => Date.parse(iso) }), set: Option.getOrUndefined(flags.set) };

			for (const dir of dirs) {
				const line = yield* backfill(CHECKOUT, dir, options);

				if (line !== undefined) yield* Console.log(line);
			}
		}).pipe(Effect.provide(Sets.layer(CHECKOUT, process.env))),
).pipe(Command.withDescription("Cuts the replay of each recorded run that has none from its server's replay spool into RUN/replays/PLAYER.mcpr and names it in run.json. Spools are only read."));

if (import.meta.main) runTool(Command.run(command, { version: "0.0.0" }));
