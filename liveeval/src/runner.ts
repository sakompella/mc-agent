import { Rcon, type RconUnavailable } from "@lamo/tools/rcon";
import { clientGcLog, type GameSet } from "@lamo/tools/site";
import { Cause, Clock, Context, Deferred, type Duration, Effect, Exit, FileSystem, Option, type PlatformError, Predicate, Ref, Result, Schema, type Types } from "effect";
import { round } from "@lamo/core/python-numbers";
import { arenaLock } from "./arena-lock.ts";
import { advancement, benchScoring, type ChatLine, clear as clearVerifier, prepare as prepareVerifier, unscored, verifierId } from "./bench-scoring.ts";
import { type BenchTask, type Bot, type Draw, placed, type Rules, rulesCommands, startAt, WORLD_KEY } from "./bench-tasks.ts";
import { availabilityOf, serverTelemetryIn, startedOffWorld, statusOf } from "./availability.ts";
import { changedByRun, expected, optionsFiles } from "./client-options.ts";
import type { ClientNotReady } from "./client-ready.ts";
import type { Contestant, Needs } from "./contestant.ts";
import { isOnline, whitelisted } from "./contestant.ts";
import { milestones, seeMilestones, VERIFIER } from "./early-game.ts";
import { GameConnection, overNewConnection } from "./game.ts";
import { due, type Interventions, plan as planOf, type Kill } from "./interventions.ts";
import { followPauses, UNFREEZE } from "./pause.ts";
import { type ReachTask, reach, verifierOf } from "./reach.ts";
import { deathCount, PlayerOffline, readPosition, UnexpectedReply } from "./replies.ts";
import { type Description, digest, type Segment, taskVersion } from "./run-record.ts";
import { hostRoots, recordResources, type Targets } from "./resources.ts";
import { conditionsDigest, encodeSpec, type RunSpec } from "./run-spec.ts";
import { runReplay } from "./replays.ts";
import {
	type Ending,
	type Record as RunRecordValue,
	recordOf,
	resultRow,
	type Scored,
	type Task as TaskSection,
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
import { commands, digest as sceneDigest, FAMILY_REVISION, type Scene } from "./scene.ts";
import type { Scoring } from "./scoring.ts";
import { protectRespawns, serverEvents, serverRunId, serverVersions, startRun, stopRun, Telemetry, type TelemetryUnavailable } from "./telemetry.ts";
import type { Task } from "./tasks.ts";
import { TestBots, type TestBot } from "./test-bots.ts";
import {
	type Box,
	contains,
	markFrozen,
	OVERWORLD,
	PARK_POSE,
	type Places,
	REGION,
	restoreRespawn,
	restoreWorld,
	RunFailed,
	saveWorld,
	setRespawn,
	SPAWN_POSE,
	WORLD_SETTINGS,
	writeAtomic,
} from "./world-backup.ts";
import { copyTaskWorld, forceload, loadTaskWorld, release, reset, TASK_DIMENSIONS, type Template, type TemplateChanged, unload, WORLD } from "./worlds.ts";
import { CHECKPOINT_DIR, type Continuation, writeCheckpoint } from "./continuation.ts";
import { readPlayerState, restoreCommands } from "./player-state.ts";

/** How long the client gets after the build, so it has the blocks before the contestant starts. */
const SETTLE = { arena: "1 second", bench: "2 seconds" } as const;

const MAX_BURN_WAIT_MS = 12_000;

const BOT_JOIN_MS = 60_000;

/** Bump when how bench verifiers poll changes; a task's own changes bump its revision. */
export const OVERWORLD_SPAWN = (player: string): string => `execute in ${OVERWORLD} run tp ${player} ${SPAWN_POSE}`;

/** The player still held a milestone after the clear, so a score would not be its own. */
export class StartNotClean extends Schema.TaggedError<StartNotClean>()("StartNotClean", { player: Schema.String, held: Schema.Array(Schema.String) }) {
	override get message(): string {
		return `${this.player} still has ${JSON.stringify(this.held)} after the clear`;
	}
}

/** A cleanup step that failed. Every step is attempted; the recovery records stay until the state they name is restored. */
export interface CleanupFailure {
	readonly step: string;
	readonly reason: string;
}

export class PartialCleanup extends Schema.TaggedError<PartialCleanup>()("PartialCleanup", { failures: Schema.Array(Schema.Struct({ step: Schema.String, reason: Schema.String })) }) {
	override get message(): string {
		return `Partial cleanup: ${this.failures.map(({ step, reason }) => `${step}: ${reason}`).join("; ")}`;
	}
}

const reasonOf = (cause: Cause.Cause<unknown>): string => {
	const error = Cause.squash(cause);

	return error instanceof Error ? error.message : String(error);
};

/** A named cleanup step, attempted whatever became of the steps before it. */
export type Step<R> = readonly [name: string, step: Effect.Effect<unknown, unknown, R>];

/** Runs every step and answers the ones that failed, defects included. */
export const attemptAll = <R>(steps: ReadonlyArray<Step<R>>): Effect.Effect<ReadonlyArray<CleanupFailure>, never, R> =>
	Effect.map(
		Effect.forEach(steps, ([step, effect]) => Effect.map(Effect.exit(effect), (exit) => (Exit.isFailure(exit) ? [{ step, reason: reasonOf(exit.cause) }] : []))),
		(failures) => failures.flat(),
	);

/** The first Ctrl-C asks the run to stop: the score so far is kept and the world put back. */
export class Stop extends Context.Service<Stop, { readonly requested: Deferred.Deferred<void> }>()("lamo/liveeval/Stop") {}

/** The checkout and set a run is evaluated on. */
export interface Site {
	readonly root: string;
	readonly set: GameSet;
	readonly places: Places;
	readonly runsDir: string;
	/** `YYYYMMDD-HHMMSS` in local time, then a named set's name: how every run id starts. */
	readonly stamp: Effect.Effect<string>;
}

const send = (command: string): Effect.Effect<string, RconUnavailable, Rcon> => Rcon.use((rcon) => rcon.command(command));

const sendAll = (texts: ReadonlyArray<string>) => Effect.forEach(texts, send, { discard: true });

const runIdOf = (text: string): string => text.replace(/[^A-Za-z0-9._-]/g, "-");

const burning = (player: string) => Effect.map(send(`data get entity ${player} Fire`), (reply) => Number(/(-?\d+)s\b/.exec(reply)?.[1] ?? 0) > 0);

/** Moves the player out of the way and gives every run the same start: full health and food, and no fire left from the last run's lava. */
const parkAndHeal = (player: string) =>
	Effect.gen(function* () {
		yield* send(`tp ${player} ${PARK_POSE}`);
		yield* send(`effect give ${player} minecraft:instant_health 1 10 true`);
		yield* send(`effect give ${player} minecraft:saturation 1 10 true`);
		const deadline = (yield* Clock.currentTimeMillis) + MAX_BURN_WAIT_MS;

		while ((yield* burning(player)) && (yield* Clock.currentTimeMillis) < deadline) yield* Effect.sleep("500 millis");
	});

/** Survival, noon, peaceful, full health, nothing carried, no advancement. Fails with StartNotClean when the clear did not take. */
const preparePlayer = (player: string) =>
	Effect.gen(function* () {
		yield* parkAndHeal(player);
		yield* sendAll([...WORLD_SETTINGS, `gamemode survival ${player}`, `clear ${player}`, `advancement revoke ${player} everything`]);
		const held = yield* seeMilestones(player, {}, 0);

		if (Object.keys(held).length > 0) return yield* new StartNotClean({ player, held: Object.keys(held).toSorted() });
	});

/** Why setting up or playing a run stopped it. */
export type TrialError =
	| RconUnavailable
	| UnexpectedReply
	| PlayerOffline
	| RunFailed
	| ClientNotReady
	| PartialCleanup
	| StartNotClean
	| TemplateChanged
	| TelemetryUnavailable
	| PlatformError.PlatformError;

/** What a run plays, and how it is set up, scored and put back. */
export interface Stage {
	readonly name: string;
	readonly objective: string;
	readonly seconds: number;
	readonly runId: string;
	readonly task: TaskSection;
	readonly verifier: string;
	readonly restoration: Description["restoration"];
	readonly scoring: Scoring;
	readonly region: Box | undefined;
	readonly plan: Interventions;
	readonly bots: ReadonlyArray<Bot>;
	/** The world-change record a freeze is marked in, so a restore after a crash unfreezes the server. */
	readonly frozenMark: string;
	readonly setUp: (runDir: string) => Effect.Effect<void, TrialError, Rcon | FileSystem.FileSystem>;
	readonly build: (player: string, runDir: string, started: (bot: TestBot) => Effect.Effect<void>) => Effect.Effect<void, TrialError, Rcon | FileSystem.FileSystem | TestBots>;
	/** The steps over the cleanup connection that put this kind's world back. */
	readonly putBack: (player: string) => ReadonlyArray<Step<Rcon | FileSystem.FileSystem>>;
	readonly settle: Duration.Input;
	/** Run once the contestant has started. */
	readonly started: Effect.Effect<void, RconUnavailable | TelemetryUnavailable, Rcon>;
	/** Keeps what a later segment continues from (`continuation.ts`), run before the world is put back when the run stopped short of its end; none where runs do not continue. */
	readonly checkpoint?: (player: string, runDir: string, why: string, playedS: number) => Effect.Effect<void, TrialError, Rcon | FileSystem.FileSystem>;
	/** Where the run stands among the segments of a continued run; none for a first segment. */
	readonly segment?: Segment;
	/** The world the player plays in, as the server's telemetry names it; none where the run's validity does not check it (the arena's). */
	readonly world?: string;
}

/** Ends after which a run is over and keeps no checkpoint: the objective met, the time played out. */
const FINISHED_ENDS = new Set(["done", "time"]);

/** The task section's `rules` for a run that adds respawn protection to the task's own rules; no `rules` for one that adds none. */
const protectionRule = (protection: number | undefined): Pick<TaskSection, "rules"> => {
	if (protection === undefined) return {};

	return { rules: { respawn_protection_s: protection } };
};

/** A scene family's task: build the scene in the arena, which is saved and cloned back. */
export const arenaStage = (site: Site, scene: Scene, task: Task | ReachTask, contestant: Contestant, options: { readonly seconds?: number; readonly kill?: Kill; readonly runId?: string }) =>
	Effect.gen(function* () {
		const seconds = options.seconds ?? task.seconds;
		const scenario = `${scene.family}-${scene.seed}`;
		const digestOf = sceneDigest(scene);
		const main = site.set.player;
		const scoring = "stallS" in task ? reach(scene, task) : milestones(task);

		return {
			name: task.name,
			objective: task.objective,
			seconds,
			runId: options.runId ?? runIdOf(`${yield* site.stamp}-${scenario}-${task.name}-${contestant.label}`),
			task: {
				id: `${scenario}/${task.name}`,
				name: task.name,
				scenario,
				family: scene.family,
				seed: scene.seed,
				scene_digest: digestOf,
				objective: task.objective,
				cap_s: seconds,
				version: taskVersion(digestOf, task.objective, seconds, FAMILY_REVISION[scene.family]),
			},
			verifier: "stallS" in task ? verifierOf(task) : VERIFIER,
			restoration: { method: "region-clone", region: REGION, world_settings: WORLD_SETTINGS },
			scoring,
			region: REGION,
			plan: planOf(options.kill),
			bots: [],
			frozenMark: site.places.changes,
			setUp: () => saveWorld(site.places, main, REGION, true),
			build: (player) =>
				Effect.gen(function* () {
					if (player !== main) yield* send(`tp ${main} ${PARK_POSE}`);
					yield* preparePlayer(player);
					yield* sendAll(commands(scene));
					const pose = scene.start;

					yield* send(`tp ${player} ${pose.x} ${pose.y} ${pose.z} ${pose.yaw} ${pose.pitch}`);
					yield* setRespawn(site.places, main, pose, player);
				}),
			putBack: (player) => [
				...[...new Set([player, main])].map((each): Step<Rcon> => [`return ${each}`, send(`tp ${each} ${SPAWN_POSE}`)]),
				[`clear ${player}`, send(`clear ${player}`)],
				["arena", restoreWorld(site.places, main)],
				["restore respawn", restoreRespawn(site.places, main, player, player !== main)],
				...[...WORLD_SETTINGS, "scoreboard objectives remove deaths"].map((command): Step<Rcon> => [command, send(command)]),
			],
			settle: SETTLE.arena,
			started: Effect.void,
		} satisfies Stage;
	});

/** Unfreezes, evacuates and unloads the task world, each attempted. The recovery record is dropped only when all three worked. */
export const takeDownTaskWorld = (places: Places, forget: boolean) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const record = (yield* fs.exists(places.benchWorld)) ? JSON.parse(yield* fs.readFileString(places.benchWorld)) : {};

		const failures = yield* attemptAll<Rcon>([
			...(record.frozen === true ? [["unfreeze", send(UNFREEZE)] as const] : []),
			...TASK_DIMENSIONS.map((world): Step<Rcon> => [`evacuate ${world}`, send(`execute in minecraft:${world} positioned 0 0 0 as @a[distance=0..] in ${OVERWORLD} run tp @s ${SPAWN_POSE}`)]),
			["unload", unload],
		]);

		if (failures.length > 0) return yield* new PartialCleanup({ failures });

		if (forget) yield* fs.remove(places.benchWorld, { force: true });
	});

/** A bench task on its template's natural terrain, in the task world that is copied back from the template for every run. */
export const benchStage = (
	site: Site,
	bench: {
		readonly task: Pick<BenchTask, "cap_s" | "revision" | "rules"> & { readonly name: string };
		readonly seed: number;
		readonly draw: Draw;
		readonly template: Template;
		readonly templates: string;
		readonly server: string;
		/** Seconds of Resistance V after each respawn, as the spec's `play.respawn_protection_s`; none where it gives none. */
		readonly respawnProtectionS?: number;
	},
	contestant: Contestant,
	options: { readonly seconds?: number; readonly kill?: Kill; readonly runId?: string },
) =>
	Effect.gen(function* () {
		const { task, seed, draw, template } = bench;
		const protection = bench.respawnProtectionS;
		const seconds = options.seconds ?? task.cap_s;
		const runId = options.runId ?? runIdOf(`${yield* site.stamp}-bench-${task.name}-${seed}-${contestant.label}`);
		const telemetry = yield* Telemetry;
		const main = site.set.player;
		const [sx, sz] = template.start;

		const chat = telemetry.events(serverRunId(runId)).pipe(
			Effect.map((text) =>
				serverEvents(text).flatMap((event): ChatLine[] =>
					event.type === "chat" && event.player !== null && Predicate.isString(event["message"]) ? [{ player: event.player, message: event["message"] }] : [],
				),
			),
			Effect.orElseSucceed((): ReadonlyArray<ChatLine> => []),
		);

		const placeAt = (dx: number, dz: number, command: string) => Effect.andThen(forceload(sx + dx, sz + dz, 0), send(placed(template.start, { kind: "place", dx, dz, command })));

		return {
			name: task.name,
			objective: draw.objective,
			seconds,
			runId,
			task: {
				id: `bench/${task.name}`,
				name: task.name,
				scenario: `bench/${template.name}`,
				family: "bench",
				seed,
				scene_digest: template.sha256.slice(0, 12),
				objective: draw.objective,
				cap_s: seconds,
				version: digest(protection === undefined ? [template.sha256, task.name, task.revision, seconds] : [template.sha256, task.name, task.revision, seconds, protection]),
				drawn: draw.drawn,
				...protectionRule(protection),
			},
			verifier: verifierId(task.name, task.revision),
			restoration: { method: "world-template", template: { name: template.name, seed: template.seed, sha256: template.sha256 }, world_settings: WORLD_SETTINGS },
			scoring: benchScoring(draw.verifier, chat, [sx + 0.5, sz + 0.5], task.rules.one_life),
			region: undefined,
			plan: planOf(options.kill),
			bots: draw.bots,
			frozenMark: site.places.benchWorld,
			world: WORLD,
			setUp: (runDir) =>
				Effect.gen(function* () {
					yield* takeDownTaskWorld(site.places, true);
					yield* writeAtomic(site.places.benchWorld, JSON.stringify({ world: WORLD, run_dir: runDir }));
					yield* reset(template, bench.templates, bench.server);
				}),
			build: (player, runDir, started) =>
				Effect.gen(function* () {
					if (player !== main) yield* send(`tp ${main} ${PARK_POSE}`);
					yield* preparePlayer(player);
					yield* sendAll(rulesCommands(task.rules));

					for (const step of draw.setup) yield* step.kind === "place" ? placeAt(step.dx, step.dz, step.command) : send(step.command);
					yield* prepareVerifier(draw.verifier);
					const bots = yield* TestBots;

					for (const bot of draw.bots) {
						const testBot = yield* bots.start(bot, runDir);

						yield* started(testBot);
						const waited = yield* Clock.currentTimeMillis;

						while (!(yield* isOnline(bot.name))) {
							if ((yield* Clock.currentTimeMillis) - waited >= BOT_JOIN_MS) {
								return yield* new PlayerOffline({ player: bot.name, reply: `did not join within ${BOT_JOIN_MS / 1000} s (its log: ${runDir}/${bot.name}.log)` });
							}

							yield* Effect.sleep("1 second");
						}

						yield* send(`clear ${bot.name}`);
						yield* placeAt(bot.dx, bot.dz, `tp ${bot.name} ~ ~ ~`);
					}

					yield* forceload(sx, sz, 0);
					yield* send(startAt(template.start, player));
					const [x, y, z] = yield* readPosition(player);

					yield* setRespawn(site.places, main, { x, y, z, yaw: 0, pitch: 0 }, player, WORLD_KEY);
					yield* sendAll(task.rules.kit.map((item) => `give ${player} ${item}`));
					yield* release;
				}),
			putBack: (player) => [
				...[...new Set([player, main])].map((each): Step<Rcon> => [`return ${each}`, send(OVERWORLD_SPAWN(each))]),
				[`clear ${player}`, send(`clear ${player}`)],
				["restore respawn", restoreRespawn(site.places, main, player, player !== main)],
				["verifier clear", clearVerifier(draw.verifier)],
				...[...WORLD_SETTINGS, "scoreboard objectives remove deaths"].map((command): Step<Rcon> => [command, send(command)]),
				...draw.bots.map((bot): Step<Rcon> => [`kick ${bot.name}`, send(`kick ${bot.name}`)]),
				["task world", takeDownTaskWorld(site.places, false)],
			],
			settle: SETTLE.bench,
			started: Effect.gen(function* () {
				yield* send(`execute in ${WORLD_KEY} run time set ${task.rules.time}`);

				if (protection !== undefined) yield* protectRespawns(protection);
			}),
		} satisfies Stage;
	});

/** Free play's world: the game's own rules from noon, nothing carried. */
const FREE_RULES: Rules = { difficulty: "normal", time: 6000, daylight_cycle: true, mobs: true, kit: [], one_life: false };

/** Bump when what free play sets up or how it scores changes. */
const FREE_REVISION = 1;

/** Free play of an objective on a template's natural terrain: done once the player has `advancement` if one is named, else played to its cap. */
export const freeStage = (
	site: Site,
	free: {
		readonly objective: string;
		readonly advancement: string | undefined;
		readonly rules?: Rules;
		readonly template: Template;
		readonly templates: string;
		readonly server: string;
		readonly respawnProtectionS?: number;
	},
	contestant: Contestant,
	options: { readonly seconds: number; readonly kill?: Kill; readonly continued?: Continuation },
) =>
	Effect.gen(function* () {
		const verifier = free.advancement === undefined ? unscored : advancement(free.advancement);
		const scenario = `free/${free.template.name}`;
		const { continued } = options;
		const runId = continued === undefined ? runIdOf(`${yield* site.stamp}-free-${free.template.name}-${contestant.label}`) : `${continued.segment.first}-c${continued.segment.index}`;
		const rules = free.rules ?? FREE_RULES;
		const task = { name: "free", cap_s: options.seconds, revision: FREE_REVISION, rules };
		const draw: Draw = { objective: free.objective, setup: [], bots: [], drawn: {}, verifier };

		const stage = yield* benchStage(site, { task, seed: 0, draw, template: free.template, templates: free.templates, server: free.server, respawnProtectionS: free.respawnProtectionS }, contestant, {
			...options,
			runId,
		});

		const main = site.set.player;
		const [sx, sz] = free.template.start;

		const checkpoint = (player: string, runDir: string, why: string, playedS: number) =>
			Effect.gen(function* () {
				const state = yield* readPlayerState(player);

				yield* send("save-all flush");
				yield* copyTaskWorld(free.server, `${runDir}/${CHECKPOINT_DIR}/world`);
				yield* writeCheckpoint(runDir, {
					why,
					played_s: (continued?.checkpoint.played_s ?? 0) + playedS,
					spent_before_usd: continued?.spentUsd ?? 0,
					segment: continued?.segment ?? null,
					player: state,
				});
			});

		const resumed =
			continued === undefined
				? {}
				: {
						seconds: Math.max(0, options.seconds - continued.checkpoint.played_s),
						setUp: (runDir: string) =>
							Effect.gen(function* () {
								yield* takeDownTaskWorld(site.places, true);
								yield* writeAtomic(site.places.benchWorld, JSON.stringify({ world: WORLD, run_dir: runDir }));
								yield* loadTaskWorld(`${continued.from}/${CHECKPOINT_DIR}/world`, free.server);
							}),
						build: (player: string) =>
							Effect.gen(function* () {
								if (player !== main) yield* send(`tp ${main} ${PARK_POSE}`);
								yield* preparePlayer(player);
								yield* forceload(sx, sz, 0);
								yield* send(startAt(free.template.start, player));
								const [x, y, z] = yield* readPosition(player);

								yield* setRespawn(site.places, main, { x, y, z, yaw: 0, pitch: 0 }, player, WORLD_KEY);
								yield* release;
								yield* sendAll(restoreCommands(player, continued.checkpoint.player));
							}),
						started: free.respawnProtectionS === undefined ? Effect.void : Effect.asVoid(protectRespawns(free.respawnProtectionS)),
						segment: continued.segment,
					};

		return {
			...stage,
			task: {
				...stage.task,
				id: scenario,
				scenario,
				family: "free",
				version: digest([free.template.sha256, free.objective, verifier, options.seconds, FREE_REVISION, rules, ...(free.respawnProtectionS === undefined ? [] : [free.respawnProtectionS])]),
			},
			verifier: `free-${digest([FREE_REVISION, verifier])}`,
			checkpoint,
			...resumed,
		} satisfies Stage;
	});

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

			if (yield* Effect.raceFirst(Effect.as(Deferred.await(requested), true), Effect.as(Effect.sleep(wait), false))) return yield* watched("stopped");
		}
	});

/** A run ended by the second Ctrl-C, or by the process being stopped, after its world was put back. */
export const INTERRUPTED = { type: "Interrupted", message: "the run was interrupted" } as const;

/** `watch` ends after which the contestant is not told the run is over: a planned kill, Ctrl-C. */
const UNFINISHED_ENDS = new Set(["killed", "stopped"]);

/**
 * The run's server telemetry, from before the contestant starts until before the player is sent back; without the plugin the run goes on unrecorded.
 * `server` stops the plugin's run and copies its file into the run directory, once, and cannot be interrupted: the attempt runs it as a finalizer too, so a run that
 * fails or is stopped by a second signal keeps its telemetry. `players` are tracked besides the set's player (a team run's).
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
			yield* overNewConnection(stopRun);
			const events = yield* telemetry.events(serverRunId(runId));

			yield* fs.writeFileString(`${runDir}/server.jsonl`, events);

			return { ...started.success, status: "ok" };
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

/**
 * Plays one attempt: takes the arena, sets the world up, puts the player on the start with nothing, starts the contestant, scores until
 * the run ends, and puts everything back with every step attempted, once set-up has begun, however the attempt ends. Writes the run record,
 * and `result.json` beside a scored one. An attempt that fails or is interrupted once its run directory is made leaves a failed record.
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
						ending,
					});
				});

			const attempt = Effect.gen(function* () {
				yield* arenaLock(site.places.arenaLock);
				const { rcon } = yield* GameConnection;

				return yield* Effect.provide(
					Effect.gen(function* () {
						yield* contestant.admitted(stage.objective);

						if (stage.bots.length > 0) yield* whitelisted(stage.bots.map((bot) => bot.name));
						yield* fs.makeDirectory(runDir, { recursive: true });
						yield* Ref.set(startedAt, yield* now);
						yield* Ref.set(windowStart, yield* Clock.currentTimeMillis);
						const files = optionsFiles(site.root, site.set);

						yield* Ref.set(facts, { server: yield* serverVersions, client: yield* contestant.client });
						const optionsBefore = yield* expected(files);

						yield* writeSpec(runDir, recorded);
						yield* writeDescribed;
						const bots: Array<TestBot> = [];
						const pausesRef = yield* Ref.make<Option.Option<Effect.Success<ReturnType<typeof followPauses>>>>(Option.none());
						const endRef = yield* Ref.make<string | undefined>(undefined);

						const putBack = Effect.gen(function* () {
							const stopped = yield* attemptAll<Needs>([["contestant stop", contestant.stop], ...bots.map((bot): Step<never> => [`bot ${bot.name} stop`, bot.stop])]);
							const pauses = yield* Ref.get(pausesRef);
							const end = yield* Ref.get(endRef);

							const checkpoint: ReadonlyArray<Step<Rcon | FileSystem.FileSystem>> =
								stage.checkpoint !== undefined && Option.isSome(pauses) && (end === undefined || !FINISHED_ENDS.has(end))
									? [["checkpoint", Effect.flatMap(pauses.value.played, (playedS) => stage.checkpoint?.(player, runDir, end ?? "failed", playedS) ?? Effect.void)]]
									: [];

							const steps: ReadonlyArray<Step<Rcon | FileSystem.FileSystem>> = [...(Option.isSome(pauses) ? [["pause end", pauses.value.end] as const] : []), ...checkpoint, ...stage.putBack(player)];
							const reconnected = yield* Effect.result(overNewConnection(attemptAll(steps)));
							const failures = [...stopped, ...(Result.isSuccess(reconnected) ? reconnected.success : [{ step: "cleanup connection", reason: reconnected.failure.message }])];

							if (failures.length > 0) return yield* new PartialCleanup({ failures });

							if (stage.frozenMark === site.places.benchWorld) yield* fs.remove(site.places.benchWorld, { force: true });
						});

						yield* contestant.ticking;

						const played = Effect.gen(function* () {
							yield* stage.setUp(runDir);
							yield* sendAll(["scoreboard objectives add deaths deathCount", "gamerule immediate_respawn false"]);
							yield* stage.build(player, runDir, (bot) => Effect.sync(() => void bots.push(bot)));
							yield* Effect.sleep(stage.settle);
							yield* contestant.ready;
							const pauses = yield* followPauses(contestant.pauseEvents(runDir), (frozen) => markFrozen(stage.frozenMark, frozen).pipe(Effect.orDie, Effect.provideService(FileSystem.FileSystem, fs)));

							yield* Ref.set(pausesRef, Option.some(pauses));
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

								const server = yield* recording.server;
								const resourceUse = yield* resources.stop;
								const result = yield* watched;
								const windowEnd = yield* Clock.currentTimeMillis;

								yield* Ref.set(endRef, result.end);
								const deaths = yield* overNewConnection(deathCount(player));
								const optionsChanged = yield* changedByRun(files, site.set.clientSsh !== undefined, optionsBefore);
								const unresumed = yield* pauses.unresumed;

								if (!UNFINISHED_ENDS.has(result.end)) yield* contestant.finish(Deferred.await((yield* Stop).requested));

								return { watched: result, server, resourceUse, deaths, optionsChanged, unresumed, pausedS: yield* pauses.pausedS, waits: yield* pauses.waits, windowEnd };
							}).pipe(Effect.onExit(() => recording.server));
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
				const { watched, server, resourceUse, deaths, optionsChanged, unresumed, pausedS, waits, windowEnd } = yield* attempt;
				const replay = yield* runReplay(site.root, site.set, player, { start: yield* Ref.get(windowStart), end: windowEnd }, runDir);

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
				yield* writeVerifier(runDir, verifier);
				const report = yield* contestant.report(runDir);
				const recordings: Types.Mutable<Scored["recordings"]> = { server, client_frames: report?.clientFrames ?? null, resources: resourceUse };

				if (replay !== undefined) recordings.replay = replay;
				const rateLimitedCalls = report?.rateLimitedCalls ?? 0;
				const agentOutcome = report?.agentOutcome ?? null;
				const availability = report === undefined ? undefined : availabilityOf(report.pauses.outages, true);
				const offWorld = startedOffWorld(yield* serverTelemetryIn(runDir), player, stage.world);
				const status = statusOf({ optionsChanged, offWorld, rateLimitedCalls, agentOutcome, unresumed, availability, inputsApplied: report?.usage.inputs_applied });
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

export type { RunRecordValue };
