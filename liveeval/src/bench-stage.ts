import { Rcon, type RconUnavailable } from "@lamo/tools/rcon";
import { Clock, Effect, FileSystem } from "effect";
import { advancement, benchScoring, clear as clearVerifier, prepare as prepareVerifier, unscored, verifierId } from "./bench-scoring.ts";
import { type ChatLine, spokenIn } from "./chat.ts";
import { type BenchTask, type Draw, placed, type Rules, rulesCommands, startAt, WORLD_KEY } from "./bench-tasks.ts";
import { attemptAll, PartialCleanup, type Step } from "./cleanup-steps.ts";
import { type Contestant, isOnline } from "./contestant.ts";
import type { Milestone } from "../../sandbox/src/run-facts.ts";
import { CHECKPOINT_DIR, type Continuation, writeCheckpoint } from "./continuation.ts";
import { type Kill, plan as planOf } from "./interventions.ts";
import { UNFREEZE } from "./pause.ts";
import { readPlayerState, restoreCommands } from "./player-state.ts";
import { PlayerOffline, readPosition } from "./replies.ts";
import { digest } from "./run-record.ts";
import type { Task as TaskSection } from "./run-files.ts";
import { OVERWORLD_SPAWN, preparePlayers, runIdOf, SETTLE, type Site, type Stage } from "./stage.ts";
import { protectRespawns, serverEvents, serverRunId, Telemetry } from "./telemetry.ts";
import { TestBots } from "./test-bots.ts";
import { OVERWORLD, type Places, restoreRespawn, restoreWorld, setRespawn, SPAWN_POSE, WORLD_SETTINGS, writeAtomic } from "./world-backup.ts";
import { copyTaskWorld, forceload, loadTaskWorld, release, reset, TASK_DIMENSIONS, type Template, unload, WORLD } from "./worlds.ts";

/** The stages played on a template's natural terrain in the task world: a bench task, and free play, which may continue an earlier segment. */

const BOT_JOIN_MS = 60_000;

const send = (command: string): Effect.Effect<string, RconUnavailable, Rcon> => Rcon.use((rcon) => rcon.command(command));

const sendAll = (texts: ReadonlyArray<string>) => Effect.forEach(texts, send, { discard: true });

/** Phantoms come to a player who has not slept for three game days, which the player's statistic counts over every run before; a task world has none. */
const NO_PHANTOMS = `execute in ${WORLD_KEY} run gamerule spawn_phantoms false`;

/** The rules' difficulty and mob spawning in the task world's Nether and End. */
const siblingRules = (rules: Rules): string[] =>
	TASK_DIMENSIONS.slice(1).flatMap((world) => [`execute in minecraft:${world} run difficulty ${rules.difficulty}`, `execute in minecraft:${world} run gamerule spawn_mobs ${rules.mobs}`]);

/** The task section's `rules` for a run that adds respawn protection to the task's own rules; no `rules` for one that adds none. */
const protectionRule = (protection: number | undefined): Pick<TaskSection, "rules"> => {
	if (protection === undefined) return {};

	return { rules: { respawn_protection_s: protection } };
};

/** Unfreezes the server and has it save, which a killed run may have left it not doing, then evacuates and unloads the task world, each attempted. The recovery record is dropped only when all worked. */
export const takeDownTaskWorld = (places: Places, forget: boolean) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		const failures = yield* attemptAll<Rcon>([
			["unfreeze", send(UNFREEZE)],
			["saving", send("save-on")],
			...TASK_DIMENSIONS.map((world): Step<Rcon> => [`evacuate ${world}`, send(`execute in minecraft:${world} positioned 0 0 0 as @a[distance=0..] in ${OVERWORLD} run tp @s ${SPAWN_POSE}`)]),
			["unload", unload],
		]);

		if (failures.length > 0) return yield* new PartialCleanup({ failures });

		if (forget) yield* fs.remove(places.benchWorld, { force: true });
	});

/** Puts back what a dead run of either kind left: the arena and the player's spawnpoint, and the task world when a record says one is up. Each is attempted, whatever became of the other. */
export const restoreLeftovers = (places: Places, mainPlayer: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const taskWorld: ReadonlyArray<Step<Rcon | FileSystem.FileSystem>> = (yield* fs.exists(places.benchWorld)) ? [["task world", takeDownTaskWorld(places, true)]] : [];
		const failures = yield* attemptAll<Rcon | FileSystem.FileSystem>([["arena", restoreWorld(places, mainPlayer)], ...taskWorld]);

		if (failures.length > 0) return yield* new PartialCleanup({ failures });
	});

/** Puts `player` on the template's start column, `start`, and makes it the player's spawnpoint. */
const putOnStart = (site: Site, start: readonly [number, number], player: string) =>
	Effect.gen(function* () {
		yield* send(startAt(start, player));
		const [x, y, z] = yield* readPosition(player);

		yield* setRespawn(site.places, site.set.player, { x, y, z, yaw: 0, pitch: 0 }, player, WORLD_KEY);
	});

/** A bench task on its template's natural terrain, in the task world that is copied back from the template for every run. */
export const benchStage = (
	site: Site,
	bench: {
		readonly task: Pick<BenchTask, "cap_s" | "revision" | "rules" | "rules_in_siblings"> & { readonly name: string };
		readonly seed: number;
		readonly draw: Draw;
		readonly template: Template;
		readonly templates: string;
		readonly server: string;
		/** Seconds of Resistance V after each respawn, as the spec's `play.respawn_protection_s`; none for 0. */
		readonly respawnProtectionS?: number;
	},
	contestant: Contestant,
	options: { readonly seconds?: number; readonly kill?: Kill; readonly runId?: string },
) =>
	Effect.gen(function* () {
		const { task, seed, draw, template } = bench;
		const protection = bench.respawnProtectionS === 0 ? undefined : bench.respawnProtectionS;
		const seconds = options.seconds ?? task.cap_s;
		const runId = options.runId ?? runIdOf(`${yield* site.stamp}-bench-${task.name}-${seed}-${contestant.label}`);
		const telemetry = yield* Telemetry;
		const main = site.set.player;
		const [sx, sz] = template.start;
		/** The task world's rules: what the build sets and what the trial description records. */
		const worldSettings = [...rulesCommands(task.rules), NO_PHANTOMS, ...(task.rules_in_siblings === true ? siblingRules(task.rules) : [])];

		const chat = telemetry.events(serverRunId(runId)).pipe(
			Effect.map((text) => serverEvents(text).flatMap((event) => spokenIn(event) ?? [])),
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
			verifierSpec: draw.verifier,
			restoration: { method: "world-template", template: { name: template.name, seed: template.seed, sha256: template.sha256 }, world_settings: worldSettings },
			scoring: benchScoring(draw.verifier, chat, [sx + 0.5, sz + 0.5], task.rules.one_life),
			region: undefined,
			plan: planOf(options.kill),
			bots: draw.bots,
			world: WORLD,
			setUp: (runDir) =>
				Effect.gen(function* () {
					yield* takeDownTaskWorld(site.places, true);
					yield* writeAtomic(site.places.benchWorld, JSON.stringify({ world: WORLD, run_dir: runDir }));
					yield* reset(template, bench.templates, bench.server);
				}),
			build: (players, runDir, started) =>
				Effect.gen(function* () {
					yield* preparePlayers(main, players);
					yield* sendAll(worldSettings);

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

					for (const player of players) {
						yield* putOnStart(site, template.start, player);
						yield* sendAll(task.rules.kit.map((item) => `give ${player} ${item}`));
					}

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
const FREE_REVISION = 2;

/** Free play of an objective on a template's natural terrain: done once the player has `advancement` if one is named, else played to its cap. */
export const freeStage = (
	site: Site,
	free: {
		readonly objective: string;
		readonly advancement: string | undefined;
		/** The steps the agent's nudges name, as the spec's `play.milestones`. */
		readonly milestones?: ReadonlyArray<Milestone>;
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

				yield* copyTaskWorld(free.server, `${runDir}/${CHECKPOINT_DIR}/world`);
				yield* writeCheckpoint(runDir, {
					why,
					played_s: (continued?.checkpoint.played_s ?? 0) + playedS,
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
						build: (players: ReadonlyArray<string>) =>
							Effect.gen(function* () {
								yield* preparePlayers(main, players);
								yield* forceload(sx, sz, 0);

								for (const player of players) yield* putOnStart(site, free.template.start, player);
								yield* release;

								for (const player of players) yield* sendAll(restoreCommands(player, continued.checkpoint.player));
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
				version: digest([
					free.template.sha256,
					free.objective,
					verifier,
					options.seconds,
					FREE_REVISION,
					rules,
					...(free.respawnProtectionS === undefined ? [] : [free.respawnProtectionS]),
					...(free.milestones === undefined ? [] : [free.milestones]),
				]),
			},
			verifier: `free-${digest([FREE_REVISION, verifier])}`,
			checkpoint,
			...resumed,
		} satisfies Stage;
	});
