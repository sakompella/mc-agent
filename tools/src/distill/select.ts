import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Option, Schema } from "effect";
import { type Message, messageText } from "../../../sandbox/src/records.ts";
import { type Checked, checkCompletion } from "./completion.ts";
import type { Play } from "./session.ts";

/** What a bench verifier adds that the export reads: the right answer of an answer task, and a team player's team run. */
const Bench = Schema.Struct({ answer: Schema.optionalKey(Schema.NullOr(Schema.Number)), team_run: Schema.optionalKey(Schema.NullOr(Schema.String)) });

/** The parts of a run record (`run.json`) the export reads. */
const RunRecord = Schema.Struct({
	outcome: Schema.String,
	task: Schema.Struct({ id: Schema.String, objective: Schema.String, cap_s: Schema.Number }),
	agent: Schema.Struct({ models: Schema.Record(Schema.String, Schema.String), run_dir: Schema.String }),
	trial: Schema.optionalKey(Schema.Struct({ player: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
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
	/** The agent's run directory, with its records and trace. */
	readonly agentDir: string;
	readonly task: string;
	readonly objective: string;
	readonly capS: number;
	readonly mainModel: string;
	readonly valid: boolean;
	readonly done: boolean;
	readonly milestones: number;
	/** Whether the player was one of a team, whose milestones are the team's. */
	readonly team: boolean;
	/** The telemetry check of a run the harness did not score done (`checkCompletion`), when one fits it. */
	readonly checked: Checked | null;
};

const decode = Schema.decodeUnknownOption(RunRecord);

/** The run of an evaluator's run directory (`logs/runs/<id>`), from its record; undefined without one an agent played. */
export const readRun = (runDir: string): Run | undefined => {
	const path = join(runDir, "run.json");

	if (!existsSync(path)) return undefined;
	const found = decode(JSON.parse(readFileSync(path, "utf8")));

	if (Option.isNone(found)) return undefined;
	const record = found.value;
	const done = record.verifier?.done === true;
	const valid = record.outcome === "scored" && record.validity?.status === "ok";
	const answer = record.verifier?.bench?.answer ?? undefined;
	const checkable = { runDir, player: record.trial?.player ?? "", objective: record.task.objective, answer };

	return {
		id: basename(runDir),
		agentDir: record.agent.run_dir,
		task: record.task.id,
		objective: record.task.objective,
		capS: record.task.cap_s,
		mainModel: record.agent.models["main"] ?? "",
		valid,
		done,
		milestones: Object.keys(record.verifier?.milestones ?? {}).length,
		team: (record.verifier?.bench?.team_run ?? null) !== null,
		checked: done || !valid ? null : (checkCompletion(checkable) ?? null),
	};
};

/**
 * Why a run is left out of the export, or undefined for one it takes: a valid score whose agent reached a milestone or met the objective, as the harness scored it
 * or as its telemetry check found (a bench answer whispered before whispers counted, a free play run no verifier scores).
 */
export const leftOut = (run: Run, mainModel: string): string | undefined => {
	if (!run.mainModel.includes(mainModel)) return `main model ${run.mainModel}`;

	if (!run.valid) return "not a valid score";

	if (!run.done && run.milestones === 0 && run.checked?.done !== true) return run.checked === null ? "no milestone" : `failed its ${run.checked.check} check`;

	return undefined;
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
