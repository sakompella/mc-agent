import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Effect, Predicate, Result, Schema, type Types } from "effect";
import { type AiConfig as AiConfigType, isAiConfig } from "../../sandbox/src/ai-config.ts";
import { DEFAULT_AI_CONFIG } from "../../sandbox/src/ai-config.ts";
import { BASH_WAIT_MS } from "../../sandbox/src/bash.ts";
import { ASKABLE_AHEAD } from "../../sandbox/src/bridge/height-grid.ts";
import { DEFAULT_GRID_REACH, DEFAULT_READS, DEFAULT_SIGHT, type GridReach, HELPER_READS, SIGHTS, sightReads } from "../../sandbox/src/helper-reads.ts";
import { DEFAULT_WIKI_DIRECTORY } from "../../sandbox/src/knowledge.ts";
import { TOOL_NAMES } from "../../sandbox/src/tool-names.ts";
import { digest } from "./run-record.ts";
import { AGENT_PATHS, readWithPieces } from "./spec-pieces.ts";
import { Rules } from "./bench-tasks.ts";
import { TASKS as EARLY_GAME_TASKS, type TaskName as EarlyGameTask } from "./tasks.ts";

/** The sandbox's own `AiConfig`, the table `--ai-config` takes: model aliases with route, model and effort, prices, and the call limits. */
export const AiConfig = Schema.declare((value: unknown): value is AiConfigType => isAiConfig(value), {
	expected: "an AI config: aliases of { route, model, effort? }, and prices, callsPerRun, callsPerExecution (sandbox/src/ai-config.ts)",
});

const Seconds = Schema.Finite.pipe(Schema.check(Schema.isGreaterThan(0)));

const NonNegative = Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)));

const Seed = Schema.Int;

/** How long after each respawn the player takes no damage, in seconds, at most the server plugin's `MAX_PROTECT_S`; free play that leaves it out gives the player none. */
const RespawnProtection = Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 60 })));

/** `RespawnProtection` of a bench play, where 0 is none; one that leaves it out is played with `BENCH_PROTECTION_S`. */
const BenchRespawnProtection = Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 60 })));

const BENCH_PROTECTION_S = 60;

/** A step toward the objective that a nudge at a stop reports (`Milestone`, `sandbox/src/run-facts.ts`). */
const Milestone = Schema.Struct({ title: Schema.NonEmptyString, needs: Schema.NonEmptyString, item: Schema.optionalKey(Schema.NonEmptyString) });

const EARLY_GAME: ReadonlyArray<EarlyGameTask> = ["table", "pickaxe"] satisfies ReadonlyArray<keyof typeof EARLY_GAME_TASKS>;

/** What the run plays: an early-game or reach scene, a bench task on its template, or free play of an objective on a template. */
export const Play = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("early_game"), task: Schema.Literals(EARLY_GAME), seed: Seed }),
	Schema.Struct({ kind: Schema.Literal("reach"), seed: Seed, stall_s: Schema.optionalKey(Seconds) }),
	Schema.Struct({
		kind: Schema.Literal("bench"),
		task: Schema.NonEmptyString,
		seed: Seed,
		template: Schema.optionalKey(Schema.NonEmptyString),
		respawn_protection_s: Schema.optionalKey(BenchRespawnProtection),
	}),
	Schema.Struct({
		kind: Schema.Literal("free"),
		objective: Schema.NonEmptyString,
		milestones: Schema.optionalKey(Schema.Array(Milestone)),
		template: Schema.optionalKey(Schema.NonEmptyString),
		advancement: Schema.optionalKey(Schema.NonEmptyString),
		rules: Schema.optionalKey(Rules),
		respawn_protection_s: Schema.optionalKey(RespawnProtection),
	}),
]);

export type Play = typeof Play.Type;

const withDefault = <S extends Schema.Top>(schema: S, value: S["Encoded"]) => schema.pipe(Schema.withDecodingDefaultKey(Effect.succeed(value)));

const Tokens = Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)));

const Count = Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)));

/**
 * The main conversation's compaction: its thresholds in tokens of context (the background compaction's start, the recent context kept verbatim, and
 * the reserve below the model's input limit above which a turn blocks on a compaction; each left out is `compactionFor`'s for the model,
 * sandbox/src/compaction.ts), and the prompt of its summaries: `game`, the default, which is
 * given the run's objective and its time (`gameSummary`), `stock`, pi-durable's, which is not told the objective, or `shelley`, where the model compacts its own
 * context with the `compact` tool when asked at the background start, and the game summary runs only at the blocking threshold (sandbox/src/compact-tool.ts).
 * Left out, it is `game`. `summary_alias` names the llm alias of the AI config whose model writes the game summaries, at its effort; left out, the main loop's
 * model writes them. The stock prompt's summaries are always the main loop's model's, so `stock` refuses it.
 */
export const CompactionSettings = Schema.Struct({
	background_start_tokens: Schema.optionalKey(Tokens),
	keep_recent_tokens: Schema.optionalKey(Tokens),
	reserve_tokens: Schema.optionalKey(Tokens),
	prompt: Schema.optionalKey(Schema.Literals(["stock", "game", "shelley"])),
	summary_alias: Schema.optionalKey(Schema.NonEmptyString),
});

export type CompactionSettings = typeof CompactionSettings.Type;

/**
 * The library a run starts with (ADR-0050): the git repository `repo` (relative to the spec) at `ref` (a branch, tag or commit, default `HEAD`), mounted read-only at `/library` in each of its containers.
 * `liveeval run` pins `ref` to its commit before the run starts, so every player and every retry of the run gets the same snapshot. With `refine`, the refine step reads the scored run's
 * records afterwards and commits its accepted edits to the repository, so the next run starts with them (`liveeval/src/refine.ts`).
 */
export const LibrarySettings = Schema.Struct({
	repo: Schema.NonEmptyString,
	ref: withDefault(Schema.NonEmptyString, "HEAD"),
	refine: withDefault(Schema.Boolean, false),
});

/**
 * How far the height grid reaches (`GridReach`, sandbox/src/helper-reads.ts): `ahead`, the cells ahead in each row, 5 to 10, and `own_column`, whether each row starts
 * with the rank of the player's own column. Each left out is the default's; a spec without the `heightGrid` read is refused one.
 */
export const HeightGridSettings = Schema.Struct({ ahead: Schema.optionalKey(Schema.Literals(ASKABLE_AHEAD)), own_column: Schema.optionalKey(Schema.Boolean) });

/** The run's height grid reach from its spec's `agent.height_grid`. */
export const gridReachOf = (settings: typeof HeightGridSettings.Type | undefined): GridReach => ({
	ahead: settings?.ahead ?? DEFAULT_GRID_REACH.ahead,
	ownColumn: settings?.own_column ?? DEFAULT_GRID_REACH.ownColumn,
});

/**
 * The programming agent's settings that change what it does: its AI config (inline, or a file, relative to the spec's), main model alias, helper reads, the height grid's reach, disabled tools, rate-limit pause, how long a `bash` call waits in milliseconds before it answers `running` (`bash_wait_ms`, default 15,000), seed knowledge, the library (`LibrarySettings`),
 * compaction thresholds, `state_dump`, whether bash results, deaths and nudges end with what the newest frame shows a player,
 * `porcelain`, whether the run's `mcsdk` has `bot`, and `frames`, whether agent code and the run's models may get images, the game's frames among them (each of the last three on unless the spec turns it off), and `act`, whether the main loop has the `act` tool (off unless the spec turns it on).
 * `coordinates` (off unless the spec turns it on) gives the agent the player's feet from the world spawn the run starts at, in the SDK's observations and the state lines (ADR-0030 otherwise keeps the position out); it adds the `coordinates` read to `reads`, which can also name it.
 * `sight` (`around` by default, the user, 2026-11-22; or `screen`) is what the agent may see (ADR-0030, ADR-0052): `screen` is what a player's screen shows; `around`, the default, adds the `around` read, the blocks and entities in every direction that have a line of sight from the player's eyes within 48 blocks, for runs where turning to look costs too many turns. It never lets an input act on what it names: breaks, uses and attacks land only on what the crosshair meets. `sight` is part of the spec's digest, so runs compare only with runs of the same sight.
 * `frame_format` (`png` or `jpeg`) is the format of the images the run's models get, PNG unless the spec names JPEG (`frameFormatOf`), and `frame_quality` the JPEG quality, 1 to 100.
 * `nudge_pacing` (off unless the spec names it; ADR-0042 nudges every stop at once) makes a stop after `after` turns in a row with no tool call wait `wait_s` seconds for something else to start a turn before its nudge.
 */
export const AgentSpec = Schema.Struct({
	ai_config: Schema.optionalKey(AiConfig),
	ai_config_file: Schema.optionalKey(Schema.NonEmptyString),
	model: withDefault(Schema.NonEmptyString, "main"),
	reads: withDefault(Schema.Array(Schema.Literals(HELPER_READS)), DEFAULT_READS),
	height_grid: Schema.optionalKey(HeightGridSettings),
	disabled_tools: withDefault(Schema.Array(Schema.Literals(TOOL_NAMES)), []),
	max_pause_minutes: withDefault(NonNegative, 15),
	bash_wait_ms: withDefault(Tokens, BASH_WAIT_MS),
	seed_knowledge: Schema.optionalKey(Schema.NonEmptyString),
	wiki: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.NonEmptyString])),
	library: Schema.optionalKey(LibrarySettings),
	compaction: Schema.optionalKey(CompactionSettings),
	state_dump: withDefault(Schema.Boolean, true),
	porcelain: withDefault(Schema.Boolean, true),
	frames: withDefault(Schema.Boolean, true),
	frame_format: Schema.optionalKey(Schema.Literals(["png", "jpeg"])),
	frame_quality: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 100 })))),
	act: withDefault(Schema.Boolean, false),
	nudge_pacing: Schema.optionalKey(Schema.Struct({ after: Count, wait_s: Seconds })),
	coordinates: withDefault(Schema.Boolean, false),
	sight: withDefault(Schema.Literals(SIGHTS), DEFAULT_SIGHT),
});

/** The server's `/tick rate` when a run is left to the game's own: 20 ticks a second. */
export const DEFAULT_TICK_RATE = 20;

/**
 * The server a run plays on: `tick_rate`, the server's ticks a second for the run (`/tick rate`, 20 when left out), which the evaluator sets once the world is built and puts
 * back to 20 when the world is put back. Over 20 the client needs the mod's experimental fast ticks to keep up (mod/README.md, "Experimental fast ticks"), which the
 * ready probe checks. A rate other than 20 is in the spec's digest, so runs at different rates do not compare.
 */
export const ServerSpec = Schema.Struct({ tick_rate: withDefault(Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }))), DEFAULT_TICK_RATE) });

const SetName = Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9_]{1,16}$/)));

/**
 * One player of a team: the set whose client it plays through (the run's set, or a player of that set's server that `tools/clients.sh add` made),
 * its name in the game, which must be the name that set's client plays as (`tools/clients.sh rename` changes that; the run does not), an optional personality, so that the players' attempts differ (no role: the players split the work themselves), and its agent's settings over the run's, key by key (an `ai_config` or `ai_config_file` here replaces the run's AI config).
 */
export const TeamPlayer = Schema.Struct({
	set: SetName,
	name: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9_]{3,16}$/)))),
	personality: Schema.optionalKey(Schema.NonEmptyString),
	agent: Schema.optionalKey(Schema.JsonObject),
});

export type TeamPlayer = typeof TeamPlayer.Type;

/** A name that is one folder: a template's, in the templates directory, or a team home's, in `logs/team-homes`. */
const TemplateName = Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/)));

/**
 * A team run (ADR-0048): its players on the run's set's server, one world and one objective, each started `stagger_s` seconds after the one before.
 * With `save_world_as`, the world as the run leaves it is saved as that template at its end, however it ends, for the next run to play on (ADR-0048).
 * With `home`, each player's own folder `/team/home/NAME` starts as the team home of that name left it and is kept there at the run's end, however it ends, so a
 * player's notes last from run to run under its name (`logs/team-homes/HOME/NAME`).
 */
export const Team = Schema.Struct({
	players: Schema.Array(TeamPlayer).pipe(Schema.check(Schema.isMinLength(1))),
	stagger_s: withDefault(NonNegative, 5),
	save_world_as: Schema.optionalKey(TemplateName),
	home: Schema.optionalKey(TemplateName),
});

export type Team = typeof Team.Type;

/**
 * A run (`liveeval run SPEC`, `agent --config SPEC`): its set, what it plays, its time cap in seconds of play (the task's own when left out),
 * the agent, or a human test player instead, the server's tick rate (`ServerSpec`), a planned kill, server reminders of the time left, and how often a rate-limited run is played again.
 * With `team`, several agents play it together, one per player of `team.players`, on the set's server (`liveeval/src/team.ts`); `agent` is then each player's agent before its own settings.
 * `label` names the run and is not a condition of it.
 */
export const RunSpec = Schema.Struct({
	label: withDefault(Schema.NonEmptyString, "programming"),
	set: withDefault(SetName, "lamo"),
	play: Play,
	seconds: Schema.optionalKey(Seconds),
	human: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isPattern(/^human_[a-z0-9]{1,10}$/)))),
	agent: withDefault(AgentSpec, {}),
	server: withDefault(ServerSpec, {}),
	kill_at_s: Schema.optionalKey(NonNegative),
	reminder_every_s: Schema.optionalKey(Seconds),
	retry_rate_limited: withDefault(Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))), 0),
	team: Schema.optionalKey(Team),
});

export type RunSpec = typeof RunSpec.Type;

/** A spec as a run plays it, its AI config inline. */
export type LoadedSpec = RunSpec & { readonly agent: { readonly ai_config: AiConfigType; readonly ai_config_file?: never; readonly wiki?: string } };

export const encodeSpec = Schema.encodeSync(RunSpec);

export class SpecInvalid extends Schema.TaggedError<SpecInvalid>()("SpecInvalid", { file: Schema.String, reason: Schema.String }) {
	override get message(): string {
		return `${this.file}: ${this.reason}`;
	}
}

const readText = (file: string): Result.Result<string, SpecInvalid> =>
	Result.try({ try: () => readFileSync(file, "utf8"), catch: (error) => new SpecInvalid({ file, reason: error instanceof Error ? error.message : String(error) }) });

const decodeJson = <S extends Schema.Codec<unknown, unknown>>(schema: S, file: string): Result.Result<S["Type"], SpecInvalid> =>
	Result.flatMap(readText(file), (text) => Result.mapError(Schema.decodeUnknownResult(Schema.fromJsonString(schema))(text), (error) => new SpecInvalid({ file, reason: error.message })));

/** Why the agent section of `spec` contradicts itself or its AI config `aiConfig`, or undefined. */
const agentConflict = (spec: RunSpec, aiConfig: LoadedSpec["agent"]["ai_config"]): string | undefined => {
	const { agent } = spec;
	const summaryAlias = agent.compaction?.summary_alias;

	if (agent.frame_format === "png" && agent.frame_quality !== undefined) return "frame_quality is the JPEG quality, and frame_format is png";

	if (agent.height_grid !== undefined && !agent.reads.includes("heightGrid")) return "agent.height_grid needs the heightGrid read";

	if (summaryAlias !== undefined && agent.compaction?.prompt === "stock") return "compaction.summary_alias needs the game summary, and the prompt is stock";

	if (summaryAlias !== undefined && [undefined, "typesafeai"].includes(aiConfig.aliases[summaryAlias]?.route)) return `compaction.summary_alias ${summaryAlias} is not an llm alias of the AI config`;

	return undefined;
};

/** Why the team of `spec` cannot play it, or undefined. */
const teamConflict = (spec: RunSpec): string | undefined => {
	if (spec.team === undefined) return undefined;

	if (spec.play.kind !== "bench" && spec.play.kind !== "free") return "a team plays a bench task or free play on a template: one world for every player";

	return spec.human !== undefined || spec.kill_at_s !== undefined ? "a team run has no human and no kill" : undefined;
};

/** The agent's seed knowledge, wiki and library repository as absolute paths, those in the spec relative to its `file`. `spec-pieces.ts` lists the path-bearing keys too, for a piece's. */
const localPaths = (agent: RunSpec["agent"], file: string): Pick<Types.Mutable<LoadedSpec["agent"]>, "seed_knowledge" | "wiki" | "library"> => {
	const paths: Pick<Types.Mutable<LoadedSpec["agent"]>, "seed_knowledge" | "wiki" | "library"> = {};

	if (agent.seed_knowledge !== undefined) paths.seed_knowledge = resolve(dirname(file), agent.seed_knowledge);

	if (agent.wiki === true) paths.wiki = DEFAULT_WIKI_DIRECTORY;
	else if (agent.wiki !== false && agent.wiki !== undefined) paths.wiki = resolve(dirname(file), agent.wiki);

	if (agent.library !== undefined) paths.library = { ...agent.library, repo: resolve(dirname(file), agent.library.repo) };

	return paths;
};

/** `play` with a bench play's respawn protection written out. */
const withProtection = (play: Play): Play => (play.kind === "bench" ? { ...play, respawn_protection_s: play.respawn_protection_s ?? BENCH_PROTECTION_S } : play);

/**
 * `spec`, the spec of `file`, as the run plays it: its bench play's respawn protection written out, its AI config decoded and inline (the spec's own, from `aiConfigFile` or the spec's
 * `ai_config_file`, or `sandbox/ai-defaults.json`), and its seed knowledge and library repository absolute paths. Paths in the spec are relative to `file`. Two
 * AI configs at once are refused.
 */
export const resolveSpec = (spec: RunSpec, file: string, aiConfigFile?: string): Result.Result<LoadedSpec, SpecInvalid> =>
	Result.gen(function* () {
		const { ai_config: inline, ai_config_file: named, seed_knowledge: _knowledge, wiki: _wiki, ...agent } = spec.agent;
		const given = [inline, named, aiConfigFile].filter((each) => each !== undefined);

		if (given.length > 1) return yield* Result.fail(new SpecInvalid({ file, reason: "gives more than one AI config (ai_config, ai_config_file, --ai-config): keep one" }));
		const from = aiConfigFile === undefined ? (named === undefined ? undefined : resolve(dirname(file), named)) : resolve(aiConfigFile);
		const withCoordinates = agent.coordinates && !agent.reads.includes("coordinates") ? [...agent.reads, "coordinates" as const] : agent.reads;
		const reads = sightReads(withCoordinates, agent.sight);

		const resolved: Types.Mutable<LoadedSpec["agent"]> = {
			...agent,
			reads,
			ai_config: inline ?? (from === undefined ? DEFAULT_AI_CONFIG : yield* decodeJson(AiConfig, from)),
		};

		const conflict = agentConflict(spec, resolved.ai_config) ?? teamConflict(spec);

		if (conflict !== undefined) return yield* Result.fail(new SpecInvalid({ file, reason: conflict }));

		return { ...spec, play: withProtection(spec.play), agent: { ...resolved, ...localPaths(spec.agent, file) } };
	});

/** A spec written in code, named `file` in its errors, as `resolveSpec` makes it. */
export const specOf = (encoded: typeof RunSpec.Encoded, file: string): Result.Result<LoadedSpec, SpecInvalid> =>
	Result.flatMap(
		Result.mapError(Schema.decodeResult(RunSpec)(encoded), (error) => new SpecInvalid({ file, reason: error.message })),
		(spec) => resolveSpec(spec, file),
	);

/** The spec in `file`, with the pieces it extends merged in (`readWithPieces`), as `resolveSpec` makes it. */
export const loadSpec = (file: string, aiConfigFile?: string): Result.Result<LoadedSpec, SpecInvalid> =>
	Result.gen(function* () {
		const json = yield* Result.mapError(readWithPieces(file), (reason) => new SpecInvalid({ file, reason }));
		const spec = yield* Result.mapError(Schema.decodeUnknownResult(RunSpec)(json), (error) => new SpecInvalid({ file, reason: error.message }));

		return yield* resolveSpec(spec, file, aiConfigFile);
	});

const isJsonObject = (value: Schema.Json | undefined): value is Schema.JsonObject => Predicate.isObject(value);

/**
 * What the run's conditions are in its spec: all of it but the label, what it plays and its time cap (the record's task section names both: the cap is in the task's version) and how
 * often a rate-limited run is played again. The server's tick rate is in it only when it is not the default 20, so a run at 20 compares with runs from before the field.
 */
const conditionsOf = (spec: Schema.JsonObject): Schema.JsonObject => {
	const { label: _label, play: _play, seconds: _seconds, retry_rate_limited: _retries, server, ...conditions } = spec;
	const rate = isJsonObject(server) ? server["tick_rate"] : undefined;

	return server === undefined || rate === undefined || rate === DEFAULT_TICK_RATE ? conditions : { ...conditions, server };
};

/** `settings` of an agent with `true` for each path of a file or folder on this host. What lay there is known by its content: the description's `agent.knowledge` for a seed, a wiki or a library, the player's own spec digest for a team player's AI config. */
const withoutPaths = (settings: Schema.JsonObject): Schema.JsonObject =>
	Object.fromEntries(
		Object.entries(settings).map(([key, value]) => {
			if (key === "library" && isJsonObject(value)) return [key, { ...value, repo: true }];

			return [key, AGENT_PATHS.some((path) => path === key) && Predicate.isString(value) ? true : value];
		}),
	);

/** `holder`, a spec's conditions or a team's player, with its agent's settings `withoutPaths`. */
const agentWithoutPaths = (holder: Schema.JsonObject): Schema.JsonObject => (isJsonObject(holder["agent"]) ? { ...holder, agent: withoutPaths(holder["agent"]) } : holder);

/** The digest of a spec's conditions, the same wherever the spec and its files lie. */
const digestOf = (conditions: Schema.JsonObject): string => {
	const { team, ...alone } = agentWithoutPaths(conditions);
	const players = isJsonObject(team) ? team["players"] : undefined;

	if (!isJsonObject(team) || !Array.isArray(players)) return digest(alone);

	return digest({ ...alone, team: { ...team, players: players.map((player) => (isJsonObject(player) ? agentWithoutPaths(player) : player)) } });
};

/** The digest of the run's conditions in its spec (`conditionsOf`), for the trial description. */
export const conditionsDigest = (spec: RunSpec): string => digestOf(conditionsOf(encodeSpec(spec)));

/** The conditions digest a record of `spec` compares by. `recorded` may be from when the digest hashed the host's paths: it is then made again, so that the run still compares with later runs of its spec. */
export const comparedDigest = (recorded: string, spec: Schema.JsonObject): string => {
	const conditions = conditionsOf(spec);

	return recorded === digest(conditions) ? digestOf(conditions) : recorded;
};

/**
 * The spec player `player` of `spec`'s team plays, as `resolveSpec` makes it: the run's, on the player's set, without the team, its agent the run's with the player's own
 * settings over it, key by key; an AI config of the player's replaces the run's.
 */
export const teamPlayerSpec = (spec: LoadedSpec, player: TeamPlayer, file: string): Result.Result<LoadedSpec, SpecInvalid> => {
	const { team: _team, agent, ...rest } = encodeSpec(spec);
	const own = player.agent ?? {};
	const { ai_config: _config, ...withoutConfig } = agent ?? {};
	const base = "ai_config" in own || "ai_config_file" in own ? withoutConfig : agent;

	return Result.flatMap(
		Result.mapError(
			Schema.decodeUnknownResult(RunSpec)({ ...rest, set: player.set, agent: { ...base, ...own } }),
			(error) => new SpecInvalid({ file, reason: `team player ${player.set}: ${error.message}` }),
		),
		(decoded) => resolveSpec(decoded, file),
	);
};
