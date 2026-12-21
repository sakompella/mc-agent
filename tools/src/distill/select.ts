import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { Option, Schema } from "effect";
import { serverDirOf } from "@lamo/liveeval/run-files";
import { type Message, messageText } from "../../../sandbox/src/records.ts";
import { type Checkable, type Checked, checkCompletion } from "./completion.ts";
import type { Play } from "./session.ts";

/**
 * What a bench verifier adds that the export reads: the right answer of an answer task, a team player's team run, and the step count of a task scored by
 * milestones (`Milestones`), whose goal step is a pass.
 */
const Bench = Schema.Struct({
	answer: Schema.optionalKey(Schema.NullOr(Schema.Number)),
	team_run: Schema.optionalKey(Schema.NullOr(Schema.String)),
	milestones_total: Schema.optionalKey(Schema.NullOr(Schema.Number)),
});

/** What the export reads of a record's trial description: the alias of the agent's main model, absent in records from before descriptions. */
export const ModelDescription = Schema.optionalKey(
	Schema.NullOr(Schema.Struct({ agent: Schema.optionalKey(Schema.NullOr(Schema.Struct({ main_model: Schema.optionalKey(Schema.NullOr(Schema.String)) }))) })),
);

/** The model the run's main loop ran: the model of the alias its description names, or of `main` in a record that names none. */
export const mainModelOf = (record: { readonly description?: typeof ModelDescription.Type; readonly agent: { readonly models: Readonly<Record<string, string>> } }): string | undefined =>
	record.agent.models[record.description?.agent?.main_model ?? "main"];

/** The parts of a run record (`run.json`) the export reads. */
const RunRecord = Schema.Struct({
	description: ModelDescription,
	outcome: Schema.String,
	task: Schema.Struct({ id: Schema.String, objective: Schema.String, cap_s: Schema.Number }),
	agent: Schema.Struct({ models: Schema.Record(Schema.String, Schema.String), run_dir: Schema.String }),
	files: Schema.optionalKey(Schema.NullOr(Schema.Struct({ trace: Schema.optionalKey(Schema.NullOr(Schema.String)) }))),
	trial: Schema.optionalKey(Schema.Struct({ player: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
	segment: Schema.optionalKey(Schema.Struct({ first: Schema.String })),
	validity: Schema.optionalKey(Schema.NullOr(Schema.Struct({ status: Schema.String }))),
	verifier: Schema.optionalKey(
		Schema.NullOr(
			Schema.Struct({
				done: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
				milestones: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
				bench: Schema.optionalKey(Schema.NullOr(Bench)),
			}),
		),
	),
});

export type Run = {
	readonly id: string;
	/** The evaluator's run directory, with the run record. */
	readonly runDir: string;
	/** The directory with the run's server telemetry (`serverDirOf`): the team run's for a team player. */
	readonly serverDir: string;
	/** The agent's run directory, with its records and trace. */
	readonly agentDir: string;
	readonly task: string;
	readonly objective: string;
	readonly capS: number;
	readonly mainModel: string;
	/** The player the agent played, when the record names it. */
	readonly player: string | undefined;
	readonly valid: boolean;
	readonly done: boolean;
	readonly milestones: number;
	/** Whether the task is scored by milestones toward a goal step (a micro-skill task), so that reaching a milestone without the goal is a failure. */
	readonly binary: boolean;
	/** The team run of a player who was one of a team, whose milestones are the team's. */
	readonly teamRun: string | undefined;
	/** The attempt the run was part of, which the split keeps on one side: a team player's team run, a continued segment's first segment, else the run itself. */
	readonly episode: string;
	/** The telemetry check of a run the harness did not score done (`checkCompletion`), when one fits it. */
	readonly checked: Checked | null;
};

const decode = Schema.decodeUnknownOption(RunRecord);

/**
 * The agent's run directory: from the record's trace path, relative to the evaluator's run directory `dir`, so records copied off their host resolve; else the
 * directory the record names.
 */
export const agentDirOf = (dir: string, record: { readonly agent: { readonly run_dir: string }; readonly files?: { readonly trace?: string | null } | null }): string => {
	const trace = record.files?.trace;

	return trace === undefined || trace === null ? record.agent.run_dir : dirname(dirname(resolve(dir, trace)));
};

/** What the export reads of a verifier's bench fields: the right answer, whether the task is scored by milestones toward a goal step, and the team run of a team's player. */
const benchOf = (bench: typeof Bench.Type | null | undefined) => ({
	answer: bench?.answer ?? undefined,
	binary: (bench?.milestones_total ?? null) !== null,
	teamRun: bench?.team_run ?? undefined,
});

/**
 * The telemetry check of a run of `task` the harness did not score done (`checkCompletion`), when one fits it: a bench answer, or a free play dig. A bench task's dig
 * (M3) is judged by its milestones alone, as the free play check would pass a run that failed them.
 */
const checkOf = (task: string, checkable: Checkable): Checked | null => (checkable.answer === undefined && !task.startsWith("free/") ? null : (checkCompletion(checkable) ?? null));

/** The run of an evaluator's run directory (`logs/runs/<id>`), from its record; undefined without one an agent played. */
export const readRun = (runDir: string): Run | undefined => {
	const path = join(runDir, "run.json");

	if (!existsSync(path)) return undefined;
	const found = decode(JSON.parse(readFileSync(path, "utf8")));

	if (Option.isNone(found)) return undefined;
	const record = found.value;
	const done = record.verifier?.done === true;
	const valid = record.outcome === "scored" && record.validity?.status === "ok";
	const bench = benchOf(record.verifier?.bench);
	const answer = bench.answer;
	const serverDir = serverDirOf(runDir, bench.teamRun);
	const checkable = { serverDir, player: record.trial?.player ?? "", objective: record.task.objective, answer };

	return {
		id: basename(runDir),
		runDir,
		serverDir,
		agentDir: agentDirOf(runDir, record),
		task: record.task.id,
		objective: record.task.objective,
		capS: record.task.cap_s,
		mainModel: mainModelOf(record) ?? "",
		player: record.trial?.player ?? undefined,
		valid,
		done,
		milestones: Object.keys(record.verifier?.milestones ?? {}).length,
		binary: bench.binary,
		teamRun: bench.teamRun,
		episode: bench.teamRun ?? record.segment?.first ?? basename(runDir),
		checked: done || !valid ? null : checkOf(record.task.id, checkable),
	};
};

/**
 * Why a run is left out of the export, or undefined for one it takes: a valid score whose agent met the objective, as the harness scored it or as its telemetry
 * check found (a bench answer whispered before whispers counted, a free play run no verifier scores), or reached a milestone of a long task, where one marks real
 * progress (T13's iron milestones, the early-game tasks). A micro-skill task's milestones are easy steps toward its pass, so its runs count only when done: a
 * wrong answer reaches two of them.
 */
export const leftOut = (run: Run, mainModel: string): string | undefined => {
	if (!run.mainModel.includes(mainModel)) return `main model ${run.mainModel}`;

	if (!run.valid) return "not a valid score";

	if (run.done || run.checked?.done === true || (!run.binary && run.milestones > 0)) return undefined;

	if (run.checked !== null) return `failed its ${run.checked.check} check`;

	return run.binary ? "not done" : "no milestone";
};

/** Deaths that make a spiral: this many within `SPIRAL_MS`. */
const SPIRAL_DEATHS = 3;

const SPIRAL_MS = 120_000;

/** A run that takes no game action for this long before its last turn has stalled for the rest of it. */
const STALL_MS = 120_000;

/** Grace after the last game action, for the turns that read its outcome. */
const STALL_GRACE_MS = 30_000;

/** Why a run's useful part ends early (`tailStart`). */
export type TailWhy = "death-spiral" | "stall" | "team-tail";

/** When a team player's useful part ends: half a minute after its last productive game action, when it took turns after that; at its first turn when it took none. */
const teamTail = (play: Play): number | undefined => {
	const last = (play.productive ?? play.actions).reduce((latest, at) => Math.max(latest, at), Number.NEGATIVE_INFINITY);
	const lastTurn = play.turns.at(-1)?.start;

	if (lastTurn === undefined) return undefined;

	if (!Number.isFinite(last)) return play.turns[0]?.start;

	return lastTurn > last + STALL_GRACE_MS ? last + STALL_GRACE_MS : undefined;
};

/**
 * When the run's useful part ends, in ms since the epoch, and why; undefined when it plays to the end. A death spiral ends it at the death that makes it one (the
 * third within two minutes); a long stall, no game action in the last two minutes or more of turns, ends it half a minute after the last game action. A team
 * player's ends half a minute after its own last productive game action (any but chat): the team's milestones say nothing of what it did after that.
 */
export const tailStart = (play: Play, team = false): { readonly at: number; readonly why: TailWhy } | undefined => {
	const deaths = play.deaths.toSorted((a, b) => a - b);

	const spiral = deaths.find((death, index) => {
		const third = deaths[index + SPIRAL_DEATHS - 1];

		return third !== undefined && third - death <= SPIRAL_MS;
	});

	const lastTurn = play.turns.at(-1)?.start;
	const lastAction = play.actions.reduce((last, at) => Math.max(last, at), Number.NEGATIVE_INFINITY);
	const stall = lastTurn !== undefined && Number.isFinite(lastAction) && lastTurn - lastAction >= STALL_MS ? lastAction + STALL_GRACE_MS : undefined;
	const spiralAt = spiral === undefined ? undefined : deaths[deaths.indexOf(spiral) + SPIRAL_DEATHS - 1];

	const cuts = [
		{ at: spiralAt, why: "death-spiral" as const },
		{ at: stall, why: "stall" as const },
		{ at: team ? teamTail(play) : undefined, why: "team-tail" as const },
	].flatMap(({ at, why }) => (at === undefined ? [] : [{ at, why }]));

	return cuts.reduce<{ readonly at: number; readonly why: TailWhy } | undefined>((first, cut) => (first === undefined || cut.at < first.at ? cut : first), undefined);
};

const ERROR_TEXT = /^exit code [1-9]|\b(?:TypeError|ReferenceError|SyntaxError|RangeError|error TS\d+|BadArgument|ReadOff|NoTarget|WrongScreen|NoItem)\b|ended: ran [\d.]+ s, exit code [1-9]/;

/** Whether the turn at `at` answers an error: the message before it is a tool result that failed, or a result or bash end that says an error. */
export const recovers = (messages: readonly Message[], at: number): boolean => {
	const before = messages[at - 1];

	if (before === undefined || before.role === "assistant" || before.role === "system") return false;

	if (before.role === "toolResult" && before.isError) return true;

	return ERROR_TEXT.test(messageText(before.content));
};
