import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Option, Schema } from "effect";
import { type Message, messageText } from "../../../sandbox/src/records.ts";
import type { Play } from "./session.ts";

/** The parts of a run record (`run.json`) the export reads. */
const RunRecord = Schema.Struct({
	outcome: Schema.String,
	task: Schema.Struct({ id: Schema.String, objective: Schema.String, cap_s: Schema.Number }),
	agent: Schema.Struct({ models: Schema.Record(Schema.String, Schema.String), run_dir: Schema.String }),
	validity: Schema.optionalKey(Schema.NullOr(Schema.Struct({ status: Schema.String }))),
	verifier: Schema.optionalKey(
		Schema.NullOr(Schema.Struct({ done: Schema.optionalKey(Schema.NullOr(Schema.Boolean)), milestones: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))) })),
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
};

const decode = Schema.decodeUnknownOption(RunRecord);

/** The run of an evaluator's run directory (`logs/runs/<id>`), from its record; undefined without one an agent played. */
export const readRun = (runDir: string): Run | undefined => {
	const path = join(runDir, "run.json");

	if (!existsSync(path)) return undefined;
	const found = decode(JSON.parse(readFileSync(path, "utf8")));

	if (Option.isNone(found)) return undefined;
	const record = found.value;

	return {
		id: basename(runDir),
		agentDir: record.agent.run_dir,
		task: record.task.id,
		objective: record.task.objective,
		capS: record.task.cap_s,
		mainModel: record.agent.models["main"] ?? "",
		valid: record.outcome === "scored" && record.validity?.status === "ok",
		done: record.verifier?.done === true,
		milestones: Object.keys(record.verifier?.milestones ?? {}).length,
	};
};

/** Why a run is left out of the export, or undefined for one it takes: a valid score whose agent reached a milestone or met the objective. */
export const leftOut = (run: Run, mainModel: string): string | undefined => {
	if (!run.mainModel.includes(mainModel)) return `main model ${run.mainModel}`;

	if (!run.valid) return "not a valid score";

	if (!run.done && run.milestones === 0) return "no milestone";

	return undefined;
};

/** Deaths that make a spiral: this many within `SPIRAL_MS`. */
const SPIRAL_DEATHS = 3;

const SPIRAL_MS = 120_000;

/** A run that takes no game action for this long before its last turn has stalled for the rest of it. */
const STALL_MS = 120_000;

/** Grace after the last game action, for the turns that read its outcome. */
const STALL_GRACE_MS = 30_000;

/**
 * When the run's useful part ends, in ms since the epoch, and why; undefined when it plays to the end. A death spiral ends it at the death that makes it one (the
 * third within two minutes); a long stall, no game action in the last two minutes or more of turns, ends it half a minute after the last game action.
 */
export const tailStart = (play: Play): { readonly at: number; readonly why: "death-spiral" | "stall" } | undefined => {
	const deaths = play.deaths.toSorted((a, b) => a - b);

	const spiral = deaths.find((death, index) => {
		const third = deaths[index + SPIRAL_DEATHS - 1];

		return third !== undefined && third - death <= SPIRAL_MS;
	});

	const lastTurn = play.turns.at(-1)?.start;
	const lastAction = play.actions.reduce((last, at) => Math.max(last, at), Number.NEGATIVE_INFINITY);
	const stall = lastTurn !== undefined && Number.isFinite(lastAction) && lastTurn - lastAction >= STALL_MS ? lastAction + STALL_GRACE_MS : undefined;
	const spiralAt = spiral === undefined ? undefined : deaths[deaths.indexOf(spiral) + SPIRAL_DEATHS - 1];

	if (spiralAt !== undefined && (stall === undefined || spiralAt <= stall)) return { at: spiralAt, why: "death-spiral" };

	return stall === undefined ? undefined : { at: stall, why: "stall" };
};

const ERROR_TEXT = /^exit code [1-9]|\b(?:TypeError|ReferenceError|SyntaxError|RangeError|error TS\d+|BadArgument|ReadOff|NoTarget|WrongScreen|NoItem)\b|ended: ran [\d.]+ s, exit code [1-9]/;

/** Whether the turn at `at` answers an error: the message before it is a tool result that failed, or a result or bash end that says an error. */
export const recovers = (messages: readonly Message[], at: number): boolean => {
	const before = messages[at - 1];

	if (before === undefined || before.role === "assistant" || before.role === "system") return false;

	if (before.role === "toolResult" && before.isError) return true;

	return ERROR_TEXT.test(messageText(before.content));
};
