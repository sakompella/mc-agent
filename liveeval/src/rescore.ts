import { basename, dirname, join, resolve } from "node:path";
import { Effect, FileSystem, Predicate, Result, Schema, type Types } from "effect";
import { round } from "@lamo/core/python-numbers";
import { type Availability, availabilityOf, frozenS, serverRecordingIn, serverTelemetryIn, startedOffWorld, statusOf, telemetryLost } from "./availability.ts";
import type { AgentReport } from "./contestant.ts";
import { agentReport, RECORDS_FAILURES } from "./programming-agent.ts";
import { parseJson, type RunRecord, Verifier as VerifierSection } from "./run-record.ts";
import { RECORD, type Scored, serverDirOf, type Validity, type Verifier, VERIFIER, writeRescored } from "./run-files.ts";
import { readRecord, RecordUnreadable } from "./run-records.ts";
import { WORLD } from "./worlds.ts";

/** Records from before `RECORDS_FAILURES` named that failure so: the #258 runs. */
const HISTORICAL_RECORDS_FAILURE = /^agent exit \S+ without an outcome in /;

/** A failure after play ended because of the agent's records, not its play: such a run played to its end and lost only its score (#258). */
const failedAfterPlay = (message: string): boolean => RECORDS_FAILURES.some((start) => message.startsWith(start)) || HISTORICAL_RECORDS_FAILURE.test(message);

/** A run as the record judges it: scored with a status and a score, or failed with why. */
export interface Judged {
	readonly outcome: RunRecord["outcome"];
	readonly status: string | null;
	readonly failure: string | null;
	readonly done: boolean | null;
	readonly rewards: Readonly<Record<string, number>> | null;
}

/** One line of `liveeval rescore`: the run as recorded and as the current code judges it, which of `Judged`'s fields changed, and the availability it was judged on. */
export interface Rescored {
	readonly run_id: string;
	readonly run_dir: string;
	readonly team: boolean;
	readonly before: Judged;
	readonly after: Judged;
	readonly changed: ReadonlyArray<keyof Judged>;
	readonly availability: Availability | null;
}

const judged = (record: RunRecord): Judged =>
	record.outcome === "scored"
		? { outcome: "scored", status: record.validity.status, failure: null, done: record.verifier.done, rewards: record.verifier.rewards }
		: { outcome: "failed", status: null, failure: `${record.failure.type}: ${record.failure.message}`, done: null, rewards: null };

const isTeam = (record: RunRecord): boolean =>
	(record.outcome === "scored" && record.verifier.bench !== undefined && "team_run" in record.verifier.bench) ||
	(Predicate.isObject(record.spec) && "team" in record.spec && record.spec["team"] !== null);

/** The agent's run directory: where the record's files put its manifest, else where the evaluator puts it, `logs/programming-runs/RUN-ID` beside `logs/runs/RUN-ID`. */
const agentDirOf = (runDir: string, record: RunRecord): string => {
	const manifest = record.files["agent_manifest"];

	return manifest === undefined ? join(dirname(dirname(resolve(runDir))), "programming-runs", basename(resolve(runDir))) : dirname(dirname(resolve(runDir, manifest)));
};

/** The team run a team player's score names. */
const teamRunOf = (verifier: Verifier): string | undefined => {
	const teamRun = verifier.bench?.["team_run"];

	return Predicate.isString(teamRun) ? teamRun : undefined;
};

const decodeVerifier = Schema.decodeUnknownEffect(VerifierSection);

/** The run's `verifier.json`, written when play ended; none in a run from before it, or one that failed before play ended. */
const readVerifier = (runDir: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = join(runDir, VERIFIER);

		if (!(yield* fs.exists(path))) return undefined;
		const text = yield* fs.readFileString(path);

		return yield* decodeVerifier(yield* Effect.try({ try: () => parseJson(text), catch: (error) => new RecordUnreadable({ path, reason: String(error) }) })).pipe(
			Effect.mapError((error) => new RecordUnreadable({ path, reason: error.message })),
		);
	}).pipe(Effect.catchTag("PlatformError", (error) => Effect.fail(new RecordUnreadable({ path: join(runDir, VERIFIER), reason: error.message }))));

/** The run's server telemetry in `serverDir`, and its `recordings.server`: the scored record's own, or what a failed run's directory kept. */
const telemetryOf = (record: RunRecord, serverDir: string) =>
	Effect.gen(function* () {
		const events = yield* serverTelemetryIn(serverDir);

		return { events, server: record.outcome === "scored" ? record.recordings.server : yield* serverRecordingIn(serverDir) };
	}).pipe(Effect.mapError((error) => new RecordUnreadable({ path: serverDir, reason: error.message })));

/** The record's fields but how it ended. */
const commonOf = (record: RunRecord) => {
	if (record.outcome === "failed") {
		const { outcome: _outcome, failure: _failure, ...common } = record;

		return common;
	}

	const { outcome: _outcome, verifier: _verifier, validity: _validity, usage: _usage, recordings: _recordings, interventions: _interventions, code: _code, ...common } = record;

	return common;
};

/**
 * A run's validity judged again from its agent's report. A run alone's scored record keeps what was measured live (its frozen time, waits and unresumed wait), `live`; a
 * failed run or a team member's comes from the report.
 */
const validityAgain = (
	report: AgentReport,
	judged: {
		readonly live: Validity | undefined;
		readonly team: boolean;
		readonly telemetryLost: boolean;
		readonly offWorld: ReturnType<typeof startedOffWorld>;
		readonly availability: Availability;
		readonly optionsChanged: NonNullable<Validity["client_options_changed"]>;
	},
): Validity => {
	const { live, team, availability, optionsChanged } = judged;
	const unresumed = live === undefined ? report.pauses.unresumed : live.unresumed_wait;

	const status = statusOf({
		optionsChanged,
		telemetryLost: judged.telemetryLost,
		offWorld: judged.offWorld,
		rateLimitedCalls: report.rateLimitedCalls,
		agentOutcome: report.agentOutcome,
		unresumed,
		availability,
		inputsApplied: report.usage.inputs_applied,
	});

	const judgedNow = { status, rate_limited_calls: report.rateLimitedCalls, agent_outcome: report.agentOutcome, availability };

	return live === undefined
		? {
				...judgedNow,
				client_options_changed: optionsChanged,
				paused_s: team ? 0 : frozenS(report.pauses.outages),
				unresumed_wait: unresumed,
				rate_limit_waits: report.pauses.waits.count,
				rate_limit_wait_s: round(report.pauses.waits.waitS, 1),
			}
		: { ...live, ...judgedNow };
};

/** The scored record the current code would write for `record`: its score `verifier`, `validity`, and the usage and code of the agent's report; its interventions and recordings as they were, a failed run's `server` as its directory kept it. */
const scoredAgain = (record: RunRecord, verifier: Verifier, validity: Validity, report: AgentReport, server: Scored["recordings"]["server"]): Scored => {
	const scored: Types.Mutable<Scored> = {
		...commonOf(record),
		outcome: "scored",
		verifier,
		validity,
		usage: report.usage,
		recordings: record.outcome === "scored" ? record.recordings : { server, client_frames: null },
	};

	if (record.outcome === "scored" && record.interventions !== undefined) scored.interventions = record.interventions;

	if (report.code !== undefined) scored.code = report.code;

	return scored;
};

const JUDGED: ReadonlyArray<keyof Judged> = ["outcome", "status", "failure", "done", "rewards"];

/**
 * The run in `runDir` judged again with the current code, from its record and the agent's records, and the record the current code would write for it. The score
 * is the record's, or `verifier.json`'s for a run that failed after play ended: it came from polling the game, which no file of the run holds. What the evaluator
 * measured live (the client's options, a run alone's frozen time, waits and unresumed wait) is kept from a scored record. A failed record holds none of it: its
 * frozen time and waits come from the agent's records, what its server telemetry lost from `serverRecordingIn`, and its client options, which nothing recorded, count as
 * unchanged. A failure before play ended stays as it was.
 */
export const rescoreRun = (runDir: string) =>
	Effect.gen(function* () {
		const record = yield* readRecord(join(runDir, RECORD));
		const team = isTeam(record);
		const kept = (availability: Availability | null = null) => ({ record, row: row(record, availability) });

		const row = (after: RunRecord, availability: Availability | null): Rescored => {
			const [was, now] = [judged(record), judged(after)];

			return {
				run_id: record.trial.run_id,
				run_dir: runDir,
				team,
				before: was,
				after: now,
				changed: JUDGED.filter((key) => JSON.stringify(was[key]) !== JSON.stringify(now[key])),
				availability,
			};
		};

		if (record.agent.name === "human") return kept();
		const verifier: Verifier | undefined = record.outcome === "scored" ? record.verifier : yield* readVerifier(runDir);

		if (record.outcome === "failed" && verifier === undefined && !failedAfterPlay(record.failure.message)) return kept();
		const stoppedByEvaluator = verifier?.end === "stopped" || verifier?.end === "killed" || (record.outcome === "scored" && record.validity.agent_outcome === null);
		const reported = yield* Effect.result(agentReport(agentDirOf(runDir, record), { exitCode: null, stopped: stoppedByEvaluator, killed: verifier?.end === "killed" }, null));

		if (Result.isFailure(reported)) {
			const failed: RunRecord = { ...commonOf(record), outcome: "failed", failure: { type: reported.failure._tag, message: reported.failure.message } };

			return { record: failed, row: row(failed, null) };
		}

		const report = reported.success;

		if (verifier === undefined) {
			const message = `the agent's records read now (outcome ${String(report.agentOutcome)}), but the run has no ${VERIFIER}: the score it played for was lost`;
			const failed: RunRecord = { ...commonOf(record), outcome: "failed", failure: { type: "ScoreNotRecorded", message } };

			return { record: failed, row: row(failed, null) };
		}

		const availability = availabilityOf(report.pauses.outages, !team);
		const recorded: Validity | undefined = record.outcome === "scored" ? record.validity : undefined;
		const serverDir = serverDirOf(runDir, teamRunOf(verifier));
		const { events, server } = yield* telemetryOf(record, serverDir);
		const offWorld = startedOffWorld(events, record.trial.player, record.task.family === "bench" || record.task.family === "free" ? WORLD : undefined);

		const validity = validityAgain(report, {
			live: team ? undefined : recorded,
			team,
			telemetryLost: telemetryLost(server),
			offWorld,
			availability,
			optionsChanged: recorded?.client_options_changed ?? [],
		});

		const scored = scoredAgain(record, verifier, validity, report, server);

		return { record: scored, row: row(scored, availability) };
	});

/** `rescoreRun` over each of `runDirs`, writing `rescored.json` beside each run's record with `write`; a run whose record cannot be read is its own line, with why. */
export const rescore = (runDirs: ReadonlyArray<string>, write: boolean) =>
	Effect.forEach(runDirs, (runDir) =>
		rescoreRun(runDir).pipe(
			Effect.tap(({ record }) => (write ? writeRescored(runDir, record) : Effect.void)),
			Effect.map(({ row }): Rescored | { readonly run_dir: string; readonly error: string } => row),
			Effect.catchTag("RecordUnreadable", (error) => Effect.succeed({ run_dir: runDir, error: error.message })),
		),
	);
