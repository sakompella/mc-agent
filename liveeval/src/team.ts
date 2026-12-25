import { join } from "node:path";
import type { Bridge } from "@lamo/tools/bridge";
import { Rcon, type RconUnavailable } from "@lamo/tools/rcon";
import type { Remote } from "@lamo/tools/remote";
import type { GameSet } from "@lamo/tools/site";
import { Cause, Clock, type Context, Deferred, Effect, Exit, FileSystem, type Layer, Ref, Result, Schema, type Types } from "effect";
import { round } from "@lamo/core/python-numbers";
import { serverTelemetryIn, startedOffWorld, telemetryLost } from "./availability.ts";
import { attemptAll, PartialCleanup, type Step } from "./cleanup-steps.ts";
import { changedByRun, expected, optionsFiles } from "./client-options.ts";
import { type Client, type Contestant, type Needs, whitelisted } from "./contestant.ts";
import { GameConnection, overNewConnection } from "./game.ts";
import { deathCount } from "./replies.ts";
import { type Description, digest } from "./run-record.ts";
import { runReplay } from "./replays.ts";
import { reserveRunDirs } from "./run-leaf.ts";
import { type Ending, jsonText, recordOf, type Scored, UNKNOWN_CLIENT, UNKNOWN_SERVER, utc, writeDescription, writeRecord, writeSpec, writeVerifier } from "./run-files.ts";
import { conditionsDigest, encodeSpec, type LoadedSpec, type TeamPlayer } from "./run-spec.ts";
import { awaitArena, INTERRUPTED, serverRecording, Stop } from "./runner.ts";
import type { Scoring } from "./scoring.ts";
import { OVERWORLD_SPAWN, type Site, type Stage } from "./stage.ts";
import { appendChat, bringHomes, countLines, keepHome, setUpTeamDir, TEAM_FILES, teamHomeDir } from "./team-files.ts";
import { memberValidity, teamFields, teamVerifier, teamVerifierId } from "./team-score.ts";
import { watchTeam } from "./team-watch.ts";
import { serverVersions } from "./telemetry.ts";
import type { TestBot } from "./test-bots.ts";
import { restoreRespawn, writeAtomic } from "./world-backup.ts";

/** A player of the team: its name in the game and, told only to itself, its personality. */
export interface RosterEntry {
	readonly name: string;
	readonly personality?: string;
}

/**
 * What player `me` is told at the start, in place of the objective: the team's objective, that the team is scored together, the others' names, its own personality if it has one,
 * that they talk in the game's chat and keep plans, notes and programs in /team, and its own folder, kept for its next run with `home`. No player is given a role: the players split the work as they choose (ADR-0048). How chat and the shared folder work is in the agent's docs (sandbox/agent-docs/HARNESS.md).
 */
export const playerObjective = (objective: string, roster: ReadonlyArray<RosterEntry>, me: string, home: boolean): string => {
	const self = roster.find((entry) => entry.name === me);
	const others = roster.filter((entry) => entry.name !== me);

	return [
		`Team objective: ${objective}`,
		`You are ${me}, one of ${roster.length} players who work toward it together in this world. The team is scored together: what any player achieves counts for all.`,
		...(self?.personality === undefined ? [] : [`Your personality: ${self.personality}.`]),
		others.length === 0 ? "You play alone." : `The others: ${others.map((entry) => entry.name).join(", ")}.`,
		"All players start near the same place. Talk to your teammates in the game's chat (mcsdk.core.say). Keep plans, notes and programs in /team, a folder every player reads and writes.",
		`/team/home/${me} is your own folder${home ? ", kept under your name for your next run" : ""}.`,
	].join("\n");
};

/** What a team member's steps need besides the run's: its own client's bridge and the commands that reach its host. */
export type MemberServices = Bridge | Remote;

/** One player of a team run: its set, its entry in the roster, its run spec as its agent plays it, its contestant, and its client's services. */
export interface Member {
	readonly set: GameSet;
	readonly entry: RosterEntry;
	readonly spec: LoadedSpec;
	readonly contestant: Contestant;
	readonly services: Context.Context<MemberServices>;
}

/** The roster of the players of `team`, by player name. */
export const rosterOf = (members: ReadonlyArray<Pick<Member, "entry">>): ReadonlyArray<RosterEntry> => members.map((member) => member.entry);

/** A player's entry: `player` is its name in the game, from its set, which must be the name the spec gives it, if it gives one. */
export const entryOf = (player: string, teamPlayer: TeamPlayer): Effect.Effect<RosterEntry, TeamUnfit> =>
	teamPlayer.name !== undefined && teamPlayer.name !== player
		? Effect.fail(new TeamUnfit({ reason: `set ${teamPlayer.set} plays as ${player}, not ${teamPlayer.name}: tools/clients.sh rename ${teamPlayer.set} ${teamPlayer.name}` }))
		: Effect.succeed(teamPlayer.personality === undefined ? { name: player } : { name: player, personality: teamPlayer.personality });

/**
 * How the players other than the first are spread round the start, in blocks: at least `apart` from each other, within `within` of it, on the surface. Players on one
 * block stand in each other's view and way. Their respawn point stays the start.
 */
const SPREAD = { apart: 2, within: 5 } as const;

export class TeamUnfit extends Schema.TaggedError<TeamUnfit>()("TeamUnfit", { reason: Schema.String }) {
	override get message(): string {
		return this.reason;
	}
}

const send = (command: string): Effect.Effect<string, RconUnavailable, Rcon> => Rcon.use((rcon) => rcon.command(command));

/** Where a member's own run directory is: beside the team's, named after it and the player, so the run viewer and `liveeval history` show each player as a run. */
export const memberRunId = (teamRunId: string, player: string): string => `${teamRunId}-${player}`;

/** How a team run that failed records its failure: interrupted, or the error's tag or name and its message. */
const failureOf = (cause: Cause.Cause<unknown>) => {
	if (Cause.hasInterruptsOnly(cause)) return INTERRUPTED;
	const error = Cause.squash(cause);

	return { type: error instanceof Error && "_tag" in error ? String(error._tag) : error instanceof Error ? error.name : "Defect", message: error instanceof Error ? error.message : String(error) };
};

/** Fails unless every player is a different player and plays on the server of the run's set. */
const fitTeam = (site: Site, members: ReadonlyArray<Member>): Effect.Effect<void, TeamUnfit> => {
	const players = members.map((member) => member.set.player);

	if (new Set(players).size !== players.length) return Effect.fail(new TeamUnfit({ reason: `a player plays twice: ${players.join(", ")}` }));
	const elsewhere = members.find((member) => member.set.serverPort !== site.set.serverPort || member.set.rconPort !== site.set.rconPort || member.set.serverHost !== site.set.serverHost);

	return elsewhere === undefined
		? Effect.void
		: Effect.fail(new TeamUnfit({ reason: `set ${elsewhere.set.name} plays on ${elsewhere.set.serverHost}:${elsewhere.set.serverPort}, not on set ${site.set.name}'s server (tools/clients.sh add)` }));
};

/** `effect` with the services of `member`'s own client. */
const as = <A, E, R>(member: Member, effect: Effect.Effect<A, E, R>) => Effect.provide(effect, member.services);

/**
 * The digest of the team a player played in: the team spec's conditions (`conditionsDigest`) but where its world is saved, and each player's name, spec digest and the hashes of the
 * knowledge it was given, which its spec does not tell. Those are known once its agent started.
 */
const teamDigest = (spec: LoadedSpec, members: ReadonlyArray<Member>): Effect.Effect<string> =>
	Effect.gen(function* () {
		const players = yield* Effect.forEach(members, (member) =>
			Effect.map(member.contestant.settings, (settings) => {
				const given = Object.entries(settings?.knowledge ?? {}).filter(([, hash]) => hash !== null);

				return [member.set.player, conditionsDigest(member.spec), ...(given.length === 0 ? [] : [Object.fromEntries(given)])];
			}),
		);

		if (spec.team === undefined) return digest([conditionsDigest(spec), ...players]);
		const { save_world_as: _savedAs, ...team } = spec.team;

		return digest([conditionsDigest({ ...spec, team }), ...players]);
	});

/**
 * What a team run writes for each player: its run directory beside the team's, its trial description with what its client said of itself in `clients` and the team's
 * digest (`teamDigest`), and its run record of an ending.
 */
const memberRecords = (site: Site, stage: Stage, rcon: Layer.Layer<Rcon, RconUnavailable>, clients: ReadonlyMap<string, Client>, team: Effect.Effect<string>, startedAt: string) => {
	const runDirOf = (member: Member): string => `${site.runsDir}/${memberRunId(stage.runId, member.set.player)}`;

	const describe = (member: Member) =>
		Effect.gen(function* () {
			const description: Types.Mutable<Description> = {
				set: member.set.name,
				server: yield* Effect.orElseSucceed(Effect.provide(serverVersions, rcon), () => UNKNOWN_SERVER),
				client: clients.get(member.set.player) ?? UNKNOWN_CLIENT,
				agent: yield* member.contestant.settings,
				verifier: teamVerifierId(stage.verifier),
				restoration: stage.restoration,
				agent_manifest: yield* member.contestant.manifest,
				spec_digest: conditionsDigest(member.spec),
				team_digest: yield* team,
			};

			return description;
		});

	const record = (member: Member, ending: Ending) =>
		Effect.gen(function* () {
			const runDir = runDirOf(member);

			return yield* recordOf({
				task: stage.task,
				agent: yield* as(member, member.contestant.agent(runDir)),
				runId: memberRunId(stage.runId, member.set.player),
				set: member.set.name,
				player: member.set.player,
				runDir,
				startedAt,
				endedAt: utc(yield* Clock.currentTimeMillis),
				description: yield* describe(member),
				spec: encodeSpec(member.spec),
				clientReady: yield* member.contestant.clientReady,
				ending,
			});
		});

	return { runDirOf, describe, record };
};

/** Reads `member`'s client options as they are once its client is ready, and returns the check, run after play, of the options the run changed (`changedByRun`). */
const watchOptions = (site: Site, member: Member) =>
	Effect.gen(function* () {
		const files = optionsFiles(site.root, member.set);
		const before = yield* as(member, expected(files));

		return as(member, changedByRun(files, member.set.clientSsh !== undefined, before));
	});

/**
 * Plays a team run: takes the arena of the server every player plays on, sets the world up once, its test bots included, puts every player on the start with nothing, spreads them a few blocks apart, starts each player's
 * agent `stagger_s` apart with the roster, scores the team until the objective is met, the time is up, every agent stopped or Ctrl-C, and puts the world
 * and every player back with each step attempted, after `saveWorld`, when given, once the world was set up, and after keeping each player's own folder in the team home, with `team.home`. Writes a run record per player, beside the team's run directory, and `team.json` in it.
 * The game is not frozen while one agent waits out a rate limit: the others play on.
 */
export const runTeam = (site: Site, stage: Stage, members: ReadonlyArray<Member>, spec: LoadedSpec, staggerS: number, saveWorld?: Step<Rcon | FileSystem.FileSystem>) =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const teamDir = `${site.runsDir}/${stage.runId}`;
			const roster = rosterOf(members);
			const main = site.set.player;
			const players = members.map((member) => member.set.player);
			const now = Effect.map(Clock.currentTimeMillis, utc);
			const startedAt = yield* now;
			const windowStart = yield* Clock.currentTimeMillis;
			const scores = yield* Ref.make<Record<string, Scoring>>(Object.fromEntries(players.map((player) => [player, stage.scoring])));
			const worldUp = yield* Ref.make(false);
			const home = spec.team?.home === undefined ? undefined : teamHomeDir(site.runsDir, spec.team.home);
			const shared = join(teamDir, TEAM_FILES.shared);

			const verifier = stage.verifierSpec;

			if (verifier === undefined) return yield* new TeamUnfit({ reason: `a team plays a bench task or free play on a template, not ${stage.task.id}` });
			yield* fitTeam(site, members);
			// Every player plays on the run's server (`fitTeam`), whose one lock covers them all.
			yield* awaitArena(site.places);
			const { rcon } = yield* GameConnection;

			/** Each player's client as it reports itself before the ready probe and again after it, which may restart it, and before its agent starts, which needs its frame size. */
			const clients = new Map<string, Client>();
			const { runDirOf, describe, record } = memberRecords(site, stage, rcon, clients, teamDigest(spec, members), startedAt);

			const bots: Array<TestBot> = [];

			const putBack = Effect.gen(function* () {
				const stopped = yield* attemptAll<Needs>([
					...members.map((member): Step<Needs> => [`${member.set.player} stop`, as(member, member.contestant.stop)]),
					...bots.map((bot): Step<never> => [`bot ${bot.name} stop`, bot.stop]),
				]);

				const [first] = players;
				const others = players.filter((player) => player !== first);

				const steps: ReadonlyArray<Step<Rcon | FileSystem.FileSystem>> = [
					...(saveWorld !== undefined && (yield* Ref.get(worldUp)) ? [saveWorld] : []),
					...(home !== undefined ? players.map((player): Step<Rcon | FileSystem.FileSystem> => [`keep home of ${player}`, keepHome(home, shared, player)]) : []),
					...others.flatMap((player): ReadonlyArray<Step<Rcon | FileSystem.FileSystem>> => [
						[`return ${player}`, send(OVERWORLD_SPAWN(player))],
						[`clear ${player}`, send(`clear ${player}`)],
						[`restore respawn ${player}`, restoreRespawn(site.places, main, player, player !== main)],
					]),
					...(first === undefined ? [] : stage.putBack(first)),
				];

				const reconnected = yield* Effect.result(overNewConnection(attemptAll(steps)));
				const failures = [...stopped, ...(Result.isSuccess(reconnected) ? reconnected.success : [{ step: "cleanup connection", reason: reconnected.failure.message }])];

				if (failures.length > 0) return yield* new PartialCleanup({ failures });

				yield* fs.remove(site.places.benchWorld, { force: true });
			});

			/** What comes before the world is touched, so a client that fails its check leaves the world and every inventory as they were. */
			const preflight = Effect.gen(function* () {
				yield* setUpTeamDir(teamDir, roster);
				yield* bringHomes(home, shared, players);
				yield* writeSpec(teamDir, encodeSpec(spec));

				for (const member of members) yield* writeSpec(runDirOf(member), encodeSpec(member.spec));

				for (const member of members) clients.set(member.set.player, yield* as(member, member.contestant.client));

				for (const member of members) yield* as(member, member.contestant.ticking);
			});

			const played = Effect.gen(function* () {
				yield* stage.setUp(teamDir);
				yield* Ref.set(worldUp, true);
				yield* send("scoreboard objectives add deaths deathCount");
				yield* send("gamerule immediate_respawn false");

				yield* stage.build(players, teamDir, (bot) => Effect.sync(() => void bots.push(bot)));
				const [first, ...others] = players;

				if (first !== undefined && others.length > 0) yield* send(`execute at ${first} run spreadplayers ~ ~ ${SPREAD.apart} ${SPREAD.within} false ${others.join(" ")}`);
				yield* Effect.sleep(stage.settle);

				for (const member of members) {
					yield* as(member, member.contestant.ready);
					yield* send(`scoreboard players set ${member.set.player} deaths 0`);
				}

				for (const member of members) clients.set(member.set.player, yield* as(member, member.contestant.client));

				const optionsChecks = yield* Effect.forEach(members, (member) => watchOptions(site, member));
				const recording = yield* serverRecording(stage.runId, teamDir, players);

				return yield* Effect.gen(function* () {
					const start = yield* Clock.currentTimeMillis;

					yield* Effect.forEach(
						members,
						(member, index) =>
							Effect.andThen(
								Effect.sleep(`${index * staggerS} seconds`),
								as(member, member.contestant.start(playerObjective(stage.objective, roster, member.set.player, home !== undefined), stage.seconds, runDirOf(member))),
							),
						{ concurrency: "unbounded", discard: true },
					);
					yield* stage.started;
					yield* Effect.forEach(bots, (bot) => bot.go, { discard: true });

					for (const member of members) yield* Effect.flatMap(describe(member), (description) => writeDescription(runDirOf(member), { task: stage.task, description }));
					const chatHeard = yield* Ref.make(0);
					const end = yield* watchTeam(stage, verifier, members, scores, start, teamDir, chatHeard);
					const windowEnd = yield* Clock.currentTimeMillis;

					yield* appendChat(stage.runId, `${teamDir}/${TEAM_FILES.chat}`, chatHeard);
					const server = yield* recording.server;
					const deaths = yield* Effect.forEach(players, (player) => overNewConnection(deathCount(player)));
					const byPlayer = Object.fromEntries(Object.entries(yield* Ref.get(scores)).map(([player, scoring]) => [player, scoring.fields]));
					const team = teamFields(verifier, byPlayer);

					const verifiers = members.map((member, index) => ({
						member,
						verifier: teamVerifier(team, byPlayer[member.set.player], { id: stage.runId, end: end.end, runS: end.runS, deaths: deaths[index] ?? 0 }),
					}));

					// Before the world is put back, so a run whose cleanup fails keeps each player's score.
					yield* Effect.forEach(verifiers, ({ member, verifier: scored }) => writeVerifier(runDirOf(member), scored), { discard: true });
					const { requested } = yield* Stop;
					const optionsChanged = yield* Effect.all(optionsChecks);

					if (end.end !== "stopped") yield* Effect.forEach(members, (member) => member.contestant.finish(Deferred.await(requested)), { concurrency: "unbounded", discard: true });

					return { ...end, server, byPlayer, team, verifiers, windowEnd, optionsChanged };
				}).pipe(Effect.onExit(() => recording.server));
			});

			const attempt = Effect.provide(
				Effect.gen(function* () {
					yield* preflight;

					if (stage.bots.length > 0) yield* whitelisted(stage.bots.map((bot) => bot.name));

					return yield* Effect.onExit(played, () => putBack);
				}),
				rcon,
			);

			const recordFailure = (exit: Exit.Exit<unknown, unknown>) =>
				Effect.gen(function* () {
					if (Exit.isSuccess(exit)) return;
					const failure = failureOf(exit.cause);

					yield* writeAtomic(
						`${teamDir}/${TEAM_FILES.record}`,
						`${JSON.stringify({ run_id: stage.runId, outcome: "failed", failure, players: roster, started_at: startedAt, ended_at: yield* now }, null, 2)}\n`,
					).pipe(Effect.ignore);

					for (const member of members) yield* Effect.flatMap(record(member, { outcome: "failed", failure }), (failed) => writeRecord(runDirOf(member), failed)).pipe(Effect.ignore);
				});

			const scored = Effect.gen(function* () {
				const { end, runS, server, byPlayer, team, verifiers, windowEnd, optionsChanged } = yield* attempt;
				const rows: Array<Schema.JsonObject> = [];
				const telemetry = yield* serverTelemetryIn(teamDir);

				for (const [index, { member, verifier }] of verifiers.entries()) {
					const runDir = runDirOf(member);
					const reported = yield* Effect.result(as(member, member.contestant.report(runDir)));

					if (Result.isFailure(reported)) {
						yield* Effect.flatMap(record(member, { outcome: "failed", failure: { type: reported.failure._tag, message: reported.failure.message } }), (failed) => writeRecord(runDir, failed));
						rows.push({
							player: member.set.player,
							set: member.set.name,
							run_id: memberRunId(stage.runId, member.set.player),
							agent_outcome: null,
							failure: reported.failure.message,
						});
						continue;
					}

					const report = reported.success;
					const replay = yield* runReplay(site.root, site.set, member.set.player, { start: windowStart, end: windowEnd }, runDir);
					const recordings: Types.Mutable<Scored["recordings"]> = { server, client_frames: report?.clientFrames ?? null };

					if (replay !== undefined) recordings.replay = replay;
					const validity = memberValidity(report, { lost: telemetryLost(server), offWorld: startedOffWorld(telemetry, member.set.player, stage.world) }, optionsChanged[index] ?? []);

					const scoredRecord = yield* record(member, {
						outcome: "scored",
						verifier,
						validity,
						usage: report?.usage ?? null,
						recordings,
						extra: report?.code === undefined ? {} : { code: report.code },
					});

					yield* writeRecord(runDir, scoredRecord);
					rows.push({
						player: member.set.player,
						set: member.set.name,
						run_id: memberRunId(stage.runId, member.set.player),
						agent_outcome: validity.agent_outcome,
						cost_usd: report?.usage.cost_usd ?? null,
					});
				}

				const summary = {
					run_id: stage.runId,
					outcome: "scored",
					task: stage.task.id,
					objective: stage.objective,
					end,
					run_s: round(runS, 1),
					score: { done: team.done, time_to_done_s: team.time_to_done_s, milestones: team.milestones ?? {}, rewards: team.rewards ?? {} },
					by_player: byPlayer,
					chat_lines: yield* countLines(`${teamDir}/${TEAM_FILES.chat}`),
					players: rows,
					started_at: startedAt,
					ended_at: yield* now,
				};

				yield* writeAtomic(`${teamDir}/${TEAM_FILES.record}`, `${jsonText(JSON.parse(JSON.stringify(summary)), 2)}\n`);

				return summary;
			});

			yield* reserveRunDirs([teamDir, ...members.map(runDirOf)]);

			return yield* Effect.onExit(scored, recordFailure);
		}),
	);
