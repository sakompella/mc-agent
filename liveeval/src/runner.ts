import { Rcon, type RconUnavailable } from "@lamo/tools/rcon";
import { clientGcLog } from "@lamo/tools/site";
import { Cause, Clock, Context, Deferred, type Duration, Effect, Exit, FileSystem, Option, Ref, Result, Schema, type Types } from "effect";
import { round } from "@lamo/core/python-numbers";
import { availabilityOf, LOSSY_TELEMETRY, SERVER_RECORDING, serverTelemetryIn, startedOffWorld, statusOf, telemetryLost } from "./availability.ts";
import { attemptAll, PartialCleanup, reasonOf, type Step } from "./cleanup-steps.ts";
import { changedByRun, expected, optionsFiles } from "./client-options.ts";
import type { Contestant, Needs } from "./contestant.ts";
import { whitelisted } from "./contestant.ts";
import { GameConnection, overNewConnection } from "./game.ts";
import { due, type Interventions } from "./interventions.ts";
import { followPauses } from "./pause.ts";
import { deathCount, readPosition } from "./replies.ts";
import type { Description } from "./run-record.ts";
import { hostRoots, recordResources, type Targets } from "./resources.ts";
import { conditionsDigest, encodeSpec, type RunSpec } from "./run-spec.ts";
import { runReplay } from "./replays.ts";
import { reserveRunDirs } from "./run-leaf.ts";
import {
	type Ending,
	recordOf,
	resultRow,
	type Scored,
	UNKNOWN_CLIENT,
	UNKNOWN_SERVER,
	utc,
	type Validity,
	type Verifier,
	writeDescription,
	writeRecord,
	writeResult,
	writeSpec,
	writeVerifier,
} from "./run-files.ts";
import type { Scoring } from "./scoring.ts";
import type { Site, Stage } from "./stage.ts";
import { serverRunId, serverVersions, startRun, stopRun, Telemetry, type TelemetryUnavailable } from "./telemetry.ts";
import type { TestBot } from "./test-bots.ts";
import { contains, type Places, takeArena } from "./world-backup.ts";

/** The first Ctrl-C asks the run to stop: the score so far is kept and the world put back. A run that has not begun ends at once. */
export class Stop extends Context.Service<Stop, { readonly requested: Deferred.Deferred<void> }>()("lamo/liveeval/Stop") {}

/** Waits for `time` or until the run is asked to stop, and answers whether it was. */
export const stoppedWithin = (time: Duration.Input) => Effect.flatMap(Stop, ({ requested }) => Effect.raceFirst(Effect.as(Deferred.await(requested), true), Effect.as(Effect.sleep(time), false)));

/** `wait`, for what a run needs before it plays. A run asked to stop meanwhile is interrupted: it has no score to keep. */
const unlessStopped = <A, E, R>(wait: Effect.Effect<A, E, R>) => Effect.flatMap(Stop, ({ requested }) => Effect.raceFirst(wait, Effect.andThen(Deferred.await(requested), Effect.interrupt)));

/** Takes the arena of the run's server (`takeArena`), unless the run is asked to stop first. */
export const awaitArena = (places: Places) => unlessStopped(takeArena(places));

const send = (command: string): Effect.Effect<string, RconUnavailable, Rcon> => Rcon.use((rcon) => rcon.command(command));

const sendAll = (texts: ReadonlyArray<string>) => Effect.forEach(texts, send, { discard: true });

/** Ends after which a run is over and keeps no checkpoint: the objective met, the time played out. */
const FINISHED_ENDS = new Set(["done", "time"]);

/** A server message to the player of the time left, as `1 h 20 min left`. */
export const reminder = (player: string, leftS: number): string => {
	const minutes = Math.max(0, Math.ceil(leftS / 60));

	return `tellraw ${player} ${JSON.stringify({ text: `${Math.floor(minutes / 60)} h ${minutes % 60} min left`, color: "yellow" })}`;
};

interface Watched {
	readonly end: string;
	readonly runS: number;
	readonly leftRegionS: number | null;
	readonly scoring: Scoring;
	readonly interventions: Interventions;
}

/**
 * Polls every `scoring.pollS` until the score ends the run (`done`, `stalled`, ...), `seconds` of play have passed (`time`), the contestant
 * stopped by itself (`contestant-ended`, after one last poll), the planned kill (`killed`) or Ctrl-C (`stopped`). Each poll freezes or
 * unfreezes the game as the agent's rate-limit pauses say; times are seconds of play, paused time left out.
 */
const watch = (stage: Stage, contestant: Contestant, pauses: Effect.Success<ReturnType<typeof followPauses>>, remindEveryS: number | undefined) =>
	Effect.gen(function* () {
		const { requested } = yield* Stop;
		let scoring = stage.scoring;
		let interventions = stage.plan;
		let left: number | null = null;
		let nextReminder = remindEveryS ?? Infinity;
		const watched = (end: string) => Effect.map(pauses.played, (runS): Watched => ({ end, runS, leftRegionS: left, scoring, interventions }));

		while (true) {
			if (yield* Deferred.isDone(requested)) return yield* watched("stopped");
			const over = yield* contestant.ended;
			const tick = yield* Clock.currentTimeMillis;
			const at = yield* pauses.played;

			yield* pauses.poll;

			if (at >= nextReminder && at < stage.seconds) {
				yield* send(reminder(contestant.player, stage.seconds - at));
				nextReminder += remindEveryS ?? Infinity;
			}

			const position = yield* readPosition(contestant.player);

			scoring = yield* scoring.poll(contestant.player, at, position);

			if (left === null && stage.region !== undefined && !contains(stage.region, position)) left = round(at, 1);
			const end = scoring.end(at);

			if (end !== undefined) return yield* watched(end);

			if (contestant.kill !== undefined) {
				const step = yield* due(interventions, at, contestant.kill);

				interventions = step.interventions;

				if (step.killed) return yield* watched("killed");
			}

			if (over) return yield* watched("contestant-ended");

			if ((yield* pauses.played) >= stage.seconds) return yield* watched("time");
			const wait = Math.max(0, scoring.pollS * 1000 - ((yield* Clock.currentTimeMillis) - tick));

			if (yield* stoppedWithin(wait)) return yield* watched("stopped");
		}
	});

/** A run ended by the second Ctrl-C, or by the process being stopped, after its world was put back. */
export const INTERRUPTED = { type: "Interrupted", message: "the run was interrupted" } as const;

/** `watch` ends after which the contestant is not told the run is over: a planned kill, Ctrl-C. */
const UNFINISHED_ENDS = new Set(["killed", "stopped"]);

/**
 * The run's server telemetry, from before the contestant starts until before the player is sent back; without the plugin the run goes on unrecorded.
 * `server` stops the plugin's run and copies its file into the run directory, once, and cannot be interrupted: the attempt runs it as a finalizer too, so a run that
 * fails or is stopped by a second signal keeps its telemetry; its status is `lossy`, with the counts, when the plugin dropped events or failed to write them, also when its file could not be copied (`events`). It is kept
 * beside the telemetry too (`SERVER_RECORDING`), for a run whose cleanup then fails.
 * `players` are tracked besides the set's player (a team run's).
 */
export const serverRecording = (runId: string, runDir: string, players: ReadonlyArray<string> = []) =>
	Effect.gen(function* () {
		const started = yield* Effect.result(startRun(serverRunId(runId), players));

		if (Result.isFailure(started)) {
			const reason = started.failure.message;

			return { server: Effect.succeed<Schema.JsonObject>({ status: `unavailable: ${reason}` }) };
		}

		const telemetry = yield* Telemetry;
		const fs = yield* FileSystem.FileSystem;

		const stop = Effect.gen(function* () {
			const { dropped = 0, io_errors: ioErrors = 0 } = yield* overNewConnection(stopRun);
			const copied = yield* Effect.result(Effect.flatMap(telemetry.events(serverRunId(runId)), (events) => fs.writeFileString(`${runDir}/server.jsonl`, events)));
			const uncopied = Result.isFailure(copied) ? `unavailable: ${copied.failure.message}` : undefined;

			const lossy = { ...started.success, status: LOSSY_TELEMETRY, dropped, io_errors: ioErrors };
			const lost = uncopied === undefined ? lossy : { ...lossy, events: uncopied };
			const recording = dropped + ioErrors === 0 ? { ...started.success, status: uncopied ?? "ok" } : lost;

			yield* fs.writeFileString(`${runDir}/${SERVER_RECORDING}`, `${JSON.stringify(recording)}\n`);

			return recording;
		}).pipe(Effect.catch((error: TelemetryUnavailable | RconUnavailable | { readonly message: string }) => Effect.succeed({ ...started.success, status: `unavailable: ${error.message}` })));

		const stopped = yield* Ref.make<Schema.JsonObject | undefined>(undefined);

		const server = Effect.uninterruptible(
			Effect.gen(function* () {
				const earlier = yield* Ref.get(stopped);

				if (earlier !== undefined) return earlier;
				const result = yield* stop;

				yield* Ref.set(stopped, result);

				return result;
			}),
		);

		return { server };
	});

/** The set's client and server where they run on this host, by their pid files (client/linux/run.sh, server/run.sh), and the agent's runtime. */
const resourceTargets = (site: Site, contestant: Contestant): Targets => ({
	clientPidFile: site.set.clientSsh === undefined ? `${site.root}/run/client/${site.set.player}/run.pid` : undefined,
	serverPidFile: site.set.serverSsh === undefined ? `${site.set.serverDir ?? site.root}/server/run.pid` : undefined,
	agent: contestant.process,
});

/** What the verifier saw of a watched run: its rewards, end, time and milestones, the region it left and when, and the reach or bench score where its scoring has one. */
const verifierRecord = (stage: Stage, watched: Watched, deaths: number): Verifier => {
	const fields = watched.scoring.fields;

	const verifier: Types.Mutable<Verifier> = {
		rewards: { done: fields.done ? 1.0 : 0.0, ...fields.rewards },
		end: watched.end,
		done: fields.done,
		time_to_done_s: fields.time_to_done_s,
		run_s: round(watched.runS, 1),
		milestones: fields.milestones ?? {},
		deaths,
	};

	if (stage.region !== undefined) {
		verifier.region = stage.region;
		verifier.left_region = watched.leftRegionS !== null;
		verifier.left_region_s = watched.leftRegionS;
	}

	if (fields.reach !== undefined) verifier.reach = fields.reach;

	if (fields.bench !== undefined) verifier.bench = fields.bench;

	return verifier;
};

/**
 * Plays one attempt: takes the arena, sets the world up, puts the player on the start with nothing, starts the contestant, scores until
 * the run ends, and puts everything back with every step attempted, once set-up has begun, however the attempt ends. Writes `verifier.json` once play ends,
 * before the world is put back, the run record, and `result.json` beside a scored one. An attempt that fails or is interrupted once its run directory is made leaves a failed record.
 */
export const runTrial = (site: Site, stage: Stage, contestant: Contestant, spec: RunSpec) =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const runDir = `${site.runsDir}/${stage.runId}`;
			const player = contestant.player;
			const facts = yield* Ref.make({ server: UNKNOWN_SERVER, client: UNKNOWN_CLIENT });

			const describe = Effect.gen(function* () {
				const { server, client } = yield* Ref.get(facts);

				const description: Types.Mutable<Description> = {
					set: site.set.name,
					server,
					client,
					agent: yield* contestant.settings,
					verifier: stage.verifier,
					restoration: stage.restoration,
					agent_manifest: yield* contestant.manifest,
					spec_digest: conditionsDigest(spec),
				};

				if (stage.plan.steps.length > 0) description.interventions = stage.plan.steps.map(({ kind, at_s }) => ({ kind, at_s }));

				return description;
			});

			const writeDescribed = Effect.flatMap(describe, (description) => writeDescription(runDir, { task: stage.task, description }));
			const recorded = encodeSpec(spec);
			const startedAt = yield* Ref.make<string | undefined>(undefined);
			const windowStart = yield* Ref.make(0);
			const now = Effect.map(Clock.currentTimeMillis, utc);

			const record = (ending: Ending) =>
				Effect.gen(function* () {
					return yield* recordOf({
						task: stage.task,
						agent: yield* contestant.agent(runDir),
						runId: stage.runId,
						set: site.set.name,
						player,
						runDir,
						startedAt: (yield* Ref.get(startedAt)) ?? (yield* now),
						endedAt: yield* now,
						description: yield* describe,
						spec: recorded,
						segment: stage.segment,
						clientReady: yield* contestant.clientReady,
						ending,
					});
				});

			const attempt = Effect.gen(function* () {
				yield* awaitArena(site.places);
				const { rcon } = yield* GameConnection;

				return yield* Effect.provide(
					Effect.gen(function* () {
						yield* unlessStopped(contestant.admitted(stage.objective));

						if (stage.bots.length > 0) yield* whitelisted(stage.bots.map((bot) => bot.name));
						yield* reserveRunDirs([runDir]);
						yield* Ref.set(startedAt, yield* now);
						yield* Ref.set(windowStart, yield* Clock.currentTimeMillis);
						const files = optionsFiles(site.root, site.set);

						// Read again after the ready probe; this read keeps what the client said of itself in a run the probe fails.
						yield* Ref.set(facts, { server: yield* serverVersions, client: yield* contestant.client });
						yield* writeSpec(runDir, recorded);
						yield* writeDescribed;
						const bots: Array<TestBot> = [];
						const pausesRef = yield* Ref.make<Option.Option<Effect.Success<ReturnType<typeof followPauses>>>>(Option.none());
						/** How play ended and the seconds played, kept once as play stops, before telemetry and the other finalizers; none when its clock never started. */
						const playEnd = yield* Ref.make<{ readonly end: string | undefined; readonly playedS: number } | undefined>(undefined);

						const putBack = Effect.gen(function* () {
							const stopped = yield* attemptAll<Needs>([["contestant stop", contestant.stop], ...bots.map((bot): Step<never> => [`bot ${bot.name} stop`, bot.stop])]);
							const pauses = yield* Ref.get(pausesRef);
							const ended = yield* Ref.get(playEnd);

							const checkpoint: ReadonlyArray<Step<Rcon | FileSystem.FileSystem>> =
								stage.checkpoint !== undefined && ended !== undefined && (ended.end === undefined || !FINISHED_ENDS.has(ended.end))
									? [["checkpoint", stage.checkpoint(player, runDir, ended.end ?? "failed", ended.playedS)]]
									: [];

							const steps: ReadonlyArray<Step<Rcon | FileSystem.FileSystem>> = [...(Option.isSome(pauses) ? [["pause end", pauses.value.end] as const] : []), ...checkpoint, ...stage.putBack(player)];
							const reconnected = yield* Effect.result(overNewConnection(attemptAll(steps)));
							const failures = [...stopped, ...(Result.isSuccess(reconnected) ? reconnected.success : [{ step: "cleanup connection", reason: reconnected.failure.message }])];

							if (failures.length > 0) return yield* new PartialCleanup({ failures });

							if (stage.world !== undefined) yield* fs.remove(site.places.benchWorld, { force: true });
						});

						yield* contestant.ticking;

						const played = Effect.gen(function* () {
							yield* stage.setUp(runDir);
							yield* sendAll(["scoreboard objectives add deaths deathCount", "gamerule immediate_respawn false"]);
							yield* stage.build([player], runDir, (bot) => Effect.sync(() => void bots.push(bot)));
							yield* Effect.sleep(stage.settle);
							yield* contestant.ready;
							// The probe may have restarted the client: a start rebuilds its options.txt, and the agent's start needs the frame size of the client it plays.
							const client = yield* contestant.client;

							yield* Ref.update(facts, (known) => ({ ...known, client }));
							const optionsBefore = yield* expected(files);
							const pauses = yield* followPauses(contestant.pauseEvents(runDir));
							const stopClock = Effect.flatMap(pauses.played, (playedS) => Ref.update(playEnd, (known) => known ?? { end: undefined, playedS }));

							yield* Ref.set(pausesRef, Option.some(pauses));

							return yield* Effect.gen(function* () {
								yield* send(`scoreboard players set ${player} deaths 0`);
								const recording = yield* serverRecording(stage.runId, runDir);

								return yield* Effect.gen(function* () {
									const resources = yield* recordResources(
										runDir,
										hostRoots(site.root),
										resourceTargets(site, contestant),
										site.set.clientSsh === undefined ? clientGcLog(site.root, site.set) : undefined,
									);

									const watched = yield* Effect.gen(function* () {
										yield* contestant.start(stage.objective, stage.seconds, runDir);
										yield* stage.started;
										yield* Effect.forEach(bots, (bot) => bot.go, { discard: true });
										yield* writeDescribed;

										return yield* watch(stage, contestant, pauses, spec.reminder_every_s);
									}).pipe(Effect.exit);

									yield* Exit.isSuccess(watched) ? Ref.set(playEnd, { end: watched.value.end, playedS: watched.value.runS }) : stopClock;
									const server = yield* recording.server;
									const resourceUse = yield* resources.stop;
									const result = yield* watched;
									const windowEnd = yield* Clock.currentTimeMillis;
									const verifier = verifierRecord(stage, result, yield* overNewConnection(deathCount(player)));

									// Before the world is put back, so a run whose cleanup fails keeps its score.
									yield* writeVerifier(runDir, verifier);
									const optionsChanged = yield* changedByRun(files, site.set.clientSsh !== undefined, optionsBefore);
									const unresumed = yield* pauses.unresumed;

									if (!UNFINISHED_ENDS.has(result.end)) yield* contestant.finish(Deferred.await((yield* Stop).requested));

									return { watched: result, verifier, server, resourceUse, optionsChanged, unresumed, pausedS: yield* pauses.pausedS, waits: yield* pauses.waits, windowEnd };
								}).pipe(Effect.onExit(() => Effect.andThen(stopClock, recording.server)));
							}).pipe(Effect.onExit(() => stopClock));
						});

						return yield* Effect.onExit(played, () => putBack);
					}),
					rcon,
				);
			});

			const recordFailure = (exit: Exit.Exit<unknown, unknown>) =>
				Effect.gen(function* () {
					if (Exit.isSuccess(exit) || (yield* Ref.get(startedAt)) === undefined) return;
					const error = Cause.squash(exit.cause);

					const failure = Cause.hasInterruptsOnly(exit.cause)
						? INTERRUPTED
						: { type: error instanceof Error && "_tag" in error ? String(error._tag) : error instanceof Error ? error.name : "Defect", message: reasonOf(exit.cause) };

					yield* Effect.flatMap(record({ outcome: "failed", failure }), (failed) => writeRecord(runDir, failed));
				});

			const scoredTrial = Effect.gen(function* () {
				const { watched, verifier, server, resourceUse, optionsChanged, unresumed, pausedS, waits, windowEnd } = yield* attempt;
				const replay = yield* runReplay(site.root, site.set, player, { start: yield* Ref.get(windowStart), end: windowEnd }, runDir);
				const report = yield* contestant.report(runDir);
				const recordings: Types.Mutable<Scored["recordings"]> = { server, client_frames: report?.clientFrames ?? null, resources: resourceUse };

				if (replay !== undefined) recordings.replay = replay;
				const rateLimitedCalls = report?.rateLimitedCalls ?? 0;
				const agentOutcome = report?.agentOutcome ?? null;
				const availability = report === undefined ? undefined : availabilityOf(report.pauses.outages, true);
				const offWorld = startedOffWorld(yield* serverTelemetryIn(runDir), player, stage.world);

				const status = statusOf({
					optionsChanged,
					telemetryLost: telemetryLost(server),
					offWorld,
					rateLimitedCalls,
					agentOutcome,
					unresumed,
					availability,
					inputsApplied: report?.usage.inputs_applied,
				});

				const extra: Types.Mutable<Extract<Ending, { readonly outcome: "scored" }>["extra"]> = {};

				if (stage.plan.steps.length > 0) extra.interventions = watched.interventions.sent;

				if (report?.code !== undefined) extra.code = report.code;

				const validity: Types.Mutable<Validity> = {
					status,
					client_options_changed: optionsChanged,
					paused_s: round(pausedS, 1),
					unresumed_wait: unresumed,
					rate_limited_calls: rateLimitedCalls,
					rate_limit_waits: waits.count,
					rate_limit_wait_s: round(waits.waitS, 1),
					agent_outcome: agentOutcome,
				};

				if (availability !== undefined) validity.availability = availability;

				const scored = yield* record({
					outcome: "scored",
					verifier,
					validity,
					usage: report?.usage ?? null,
					recordings,
					extra,
				});

				// SAFETY: `recordOf` answers a scored record for a scored ending.
				const row = resultRow(scored as Scored);

				yield* writeRecord(runDir, scored);
				yield* writeResult(runDir, row);

				return row;
			});

			return yield* Effect.onExit(scoredTrial, recordFailure);
		}),
	);
