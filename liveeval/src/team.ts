import { appendFileSync, chmodSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Bridge } from "@lamo/tools/bridge";
import { Rcon, type RconUnavailable } from "@lamo/tools/rcon";
import type { Remote } from "@lamo/tools/remote";
import type { GameSet } from "@lamo/tools/site";
import { Cause, Clock, type Context, Deferred, Effect, Exit, FileSystem, Predicate, Ref, Result, Schema, type Types } from "effect";
import { round } from "@lamo/core/python-numbers";
import { arenaLock } from "./arena-lock.ts";
import { availabilityOf, serverTelemetryIn, startedOffWorld, statusOf } from "./availability.ts";
import type { Client, Contestant, Needs } from "./contestant.ts";
import { isOnline } from "./contestant.ts";
import { GameConnection, overNewConnection } from "./game.ts";
import { deathCount, PlayerOffline, readPosition } from "./replies.ts";
import type { Description } from "./run-record.ts";
import { runReplay } from "./replays.ts";
import {
	type Ending,
	jsonText,
	recordOf,
	type Scored,
	UNKNOWN_CLIENT,
	UNKNOWN_SERVER,
	utc,
	type Validity,
	type Verifier,
	writeDescription,
	writeRecord,
	writeSpec,
	writeVerifier,
} from "./run-files.ts";
import { encodeSpec, conditionsDigest, type LoadedSpec, type TeamPlayer } from "./run-spec.ts";
import { attemptAll, INTERRUPTED, OVERWORLD_SPAWN, PartialCleanup, serverRecording, type Site, type Stage, type Step, Stop } from "./runner.ts";
import type { End, ScoreFields, Scoring } from "./scoring.ts";
import { serverEvents, serverRunId, serverVersions, Telemetry } from "./telemetry.ts";
import { placesOf, restoreRespawn, writeAtomic } from "./world-backup.ts";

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

/**
 * The team's score from each player's score, by player: done when any player is, at the earliest; each milestone at the first player to reach it; the rewards
 * summed over the players (ingots held by the team, say), `done` 1 or 0; the bench fields summed where they are numbers.
 */
export const teamFields = (byPlayer: Readonly<Record<string, ScoreFields>>): ScoreFields => {
	const all = Object.values(byPlayer);
	const doneAt = all.flatMap((fields) => (fields.done && fields.time_to_done_s !== null ? [fields.time_to_done_s] : []));
	const milestones: Record<string, number> = {};
	const rewards: Record<string, number> = {};
	const bench: Record<string, number> = {};

	for (const fields of all) {
		for (const [name, at] of Object.entries(fields.milestones ?? {})) milestones[name] = Math.min(milestones[name] ?? Infinity, at);

		for (const [name, value] of Object.entries(fields.rewards ?? {})) rewards[name] = (rewards[name] ?? 0) + value;

		for (const [name, value] of Object.entries(fields.bench ?? {})) if (Predicate.isNumber(value)) bench[name] = (bench[name] ?? 0) + value;
	}

	return {
		done: all.some((fields) => fields.done),
		time_to_done_s: doneAt.length === 0 ? null : Math.min(...doneAt),
		milestones,
		rewards: { ...rewards, done: all.some((fields) => fields.done) ? 1 : 0 },
		bench,
	};
};

/** The first end a player's score ends the team's run with: a player who met the objective ends it for all; a player's own end (a death in a one-life task) does not. */
export const teamEnd = (ends: ReadonlyArray<End | undefined>): End | undefined => (ends.includes("done") ? "done" : undefined);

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
 * The team's files: the roster, the team's chat as the server heard it (one JSON line `{ time, from, text }` a message, which the runner appends as it polls and a
 * director appends its own lines to), and the folder every sandbox mounts at /team (sandbox/src/cli.ts, `--team-dir`).
 */
export const TEAM_FILES = { roster: "roster.json", chat: "chat.jsonl", shared: "shared", record: "team.json", live: "live.json" } as const;

const SHARED_DIRS = ["plans", "notes", "tools", "home"] as const;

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

/** The roster's name for whoever directs the team from outside the game, with a spec's `team.director`. */
export const DIRECTOR = "director";

/** The team's run directory: the roster (names only: a personality is told only to its own player; and the director, marked outside the game, with `director`), an empty chat log, and the shared folder with its first subfolders, open to the containers' user, which is not this one. */
const makeTeamDir = (dir: string, roster: ReadonlyArray<RosterEntry>, director: boolean) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		yield* fs.makeDirectory(dir, { recursive: true });
		yield* fs.writeFileString(
			`${dir}/${TEAM_FILES.roster}`,
			`${JSON.stringify([...roster.map(({ name }) => ({ name })), ...(director ? [{ name: DIRECTOR, outside: true as const }] : [])], null, 2)}\n`,
		);
		yield* fs.writeFileString(`${dir}/${TEAM_FILES.chat}`, "");

		for (const sub of ["", ...SHARED_DIRS.map((name) => `/${name}`)]) {
			const path = `${dir}/${TEAM_FILES.shared}${sub}`;

			yield* fs.makeDirectory(path, { recursive: true });
			yield* Effect.sync(() => chmodSync(path, 0o777));
		}
	});

/** Opens `path` and everything under it to the containers' user, which is not this one: folders to all, files readable and writable by all. */
const openToAll = (path: string): void => {
	chmodSync(path, 0o777);

	for (const entry of readdirSync(path, { withFileTypes: true })) {
		if (entry.isDirectory()) openToAll(join(path, entry.name));
		else if (entry.isFile()) chmodSync(join(path, entry.name), 0o666);
	}
};

/** Where team home `name` keeps each player's folder between runs: beside the runs directory. */
export const teamHomeDir = (runsDir: string, name: string): string => join(dirname(runsDir), "team-homes", name);

/** Makes each player's own folder `home/PLAYER` in the team's shared folder, open to the containers' user, from its folder in team home `home` when it has one. */
export const bringHomes = (home: string | undefined, shared: string, players: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		for (const player of players) {
			const into = join(shared, "home", player);

			if (home !== undefined && (yield* fs.exists(join(home, player)))) yield* fs.copy(join(home, player), into, { overwrite: true });
			else yield* fs.makeDirectory(into, { recursive: true });
			yield* Effect.sync(() => openToAll(into));
		}
	});

/** Keeps `player`'s folder from the team's shared folder in team home `home`, in place of what the home had. */
export const keepHome = (home: string, shared: string, player: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const kept = join(home, player);

		yield* fs.makeDirectory(home, { recursive: true });
		yield* fs.remove(kept, { recursive: true, force: true });
		yield* fs.copy(join(shared, "home", player), kept);
	});

const send = (command: string): Effect.Effect<string, RconUnavailable, Rcon> => Rcon.use((rcon) => rcon.command(command));

/**
 * Appends to the team's chat log the players' chat the server's telemetry heard since the last call: `heard` counts the chat events already appended. Chat that
 * starts with `/` is a command, not chat.
 */
export const appendChat = (runId: string, chatLog: string, heard: Ref.Ref<number>) =>
	Effect.gen(function* () {
		const telemetry = yield* Telemetry;

		const chat = serverEvents(yield* telemetry.events(serverRunId(runId))).flatMap((event) =>
			event.type === "chat" && event.player !== null && Predicate.isString(event["message"]) ? [{ time: new Date(event.ms).toISOString(), from: event.player, text: event["message"] }] : [],
		);

		const fresh = chat.slice(yield* Ref.get(heard)).filter((line) => !line.text.startsWith("/"));

		yield* Ref.set(heard, chat.length);

		if (fresh.length > 0) yield* Effect.sync(() => appendFileSync(chatLog, fresh.map((line) => `${JSON.stringify(line)}\n`).join("")));
	}).pipe(Effect.ignore);

const countLines = (path: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		return (yield* fs.readFileString(path)).split("\n").filter((line) => line.trim() !== "").length;
	}).pipe(Effect.orElseSucceed(() => 0));

/** Where a member's own run directory is: beside the team's, named after it and the player, so the run viewer and `liveeval history` show each player as a run. */
export const memberRunId = (teamRunId: string, player: string): string => `${teamRunId}-${player}`;

/**
 * Plays a team run: takes the arena of the run's set and of each player's set, sets the world up once, puts every player on the start with nothing, spreads them a few blocks apart, starts each player's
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
			const runDirOf = (member: Member): string => `${site.runsDir}/${memberRunId(stage.runId, member.set.player)}`;
			const as = <A, E, R>(member: Member, effect: Effect.Effect<A, E, R>) => Effect.provide(effect, member.services);
			const now = Effect.map(Clock.currentTimeMillis, utc);
			const startedAt = yield* now;
			const windowStart = yield* Clock.currentTimeMillis;
			const scores = yield* Ref.make<Record<string, Scoring>>(Object.fromEntries(players.map((player) => [player, stage.scoring])));
			const worldUp = yield* Ref.make(false);
			const home = spec.team?.home === undefined ? undefined : teamHomeDir(site.runsDir, spec.team.home);
			const shared = join(teamDir, TEAM_FILES.shared);
			const homesIn = yield* Ref.make(false);

			if (new Set(players).size !== players.length) return yield* new TeamUnfit({ reason: `a player plays twice: ${players.join(", ")}` });

			for (const member of members) {
				if (member.set.serverPort !== site.set.serverPort || member.set.rconPort !== site.set.rconPort || member.set.serverHost !== site.set.serverHost)
					return yield* new TeamUnfit({ reason: `set ${member.set.name} plays on ${member.set.serverHost}:${member.set.serverPort}, not on set ${site.set.name}'s server (tools/clients.sh add)` });
			}

			yield* arenaLock(site.places.arenaLock);

			for (const member of members) if (member.set.name !== site.set.name) yield* arenaLock(placesOf(site.root, member.set).arenaLock);
			const { rcon } = yield* GameConnection;

			/** Each player's client as it reports itself before its agent starts, which the agent's start needs (its frame size). */
			const clients = new Map<string, Client>();

			const describe = (member: Member) =>
				Effect.gen(function* () {
					const description: Types.Mutable<Description> = {
						set: member.set.name,
						server: yield* Effect.orElseSucceed(Effect.provide(serverVersions, rcon), () => UNKNOWN_SERVER),
						client: clients.get(member.set.player) ?? UNKNOWN_CLIENT,
						agent: yield* member.contestant.settings,
						verifier: stage.verifier,
						restoration: stage.restoration,
						agent_manifest: yield* member.contestant.manifest,
						spec_digest: conditionsDigest(member.spec),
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
						endedAt: yield* now,
						description: yield* describe(member),
						spec: encodeSpec(member.spec),
						ending,
					});
				});

			const putBack = Effect.gen(function* () {
				const stopped = yield* attemptAll<Needs>(members.map((member): Step<Needs> => [`${member.set.player} stop`, as(member, member.contestant.stop)]));
				const [first] = players;
				const others = players.filter((player) => player !== first);

				const steps: ReadonlyArray<Step<Rcon | FileSystem.FileSystem>> = [
					...(saveWorld !== undefined && (yield* Ref.get(worldUp)) ? [saveWorld] : []),
					...(home !== undefined && (yield* Ref.get(homesIn)) ? players.map((player): Step<Rcon | FileSystem.FileSystem> => [`keep home of ${player}`, keepHome(home, shared, player)]) : []),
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

			const played = Effect.gen(function* () {
				yield* makeTeamDir(teamDir, roster, spec.team?.director ?? false);
				yield* bringHomes(home, shared, players);
				yield* Ref.set(homesIn, true);
				yield* writeSpec(teamDir, encodeSpec(spec));

				for (const member of members) {
					yield* fs.makeDirectory(runDirOf(member), { recursive: true });
					yield* writeSpec(runDirOf(member), encodeSpec(member.spec));
				}

				for (const player of players) if (!(yield* isOnline(player))) return yield* new PlayerOffline({ player, reply: "is not on the server: start its client (tools/clients.sh, RUNBOOK.md)" });

				for (const member of members) clients.set(member.set.player, yield* as(member, member.contestant.client));

				for (const member of members) yield* as(member, member.contestant.ticking);

				yield* stage.setUp(teamDir);
				yield* Ref.set(worldUp, true);
				yield* send("scoreboard objectives add deaths deathCount");
				yield* send("gamerule immediate_respawn false");

				for (const player of [...players.filter((player) => player !== main), ...players.filter((player) => player === main)]) yield* stage.build(player, teamDir, () => Effect.void);
				const [first, ...others] = players;

				if (first !== undefined && others.length > 0) yield* send(`execute at ${first} run spreadplayers ~ ~ ${SPREAD.apart} ${SPREAD.within} false ${others.join(" ")}`);
				yield* Effect.sleep(stage.settle);

				for (const member of members) {
					yield* as(member, member.contestant.ready);
					yield* send(`scoreboard players set ${member.set.player} deaths 0`);
				}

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

					for (const member of members) yield* Effect.flatMap(describe(member), (description) => writeDescription(runDirOf(member), { task: stage.task, description }));
					const chatHeard = yield* Ref.make(0);
					const end = yield* watchTeam(stage, members, scores, start, teamDir, chatHeard);
					const windowEnd = yield* Clock.currentTimeMillis;

					yield* appendChat(stage.runId, `${teamDir}/${TEAM_FILES.chat}`, chatHeard);
					const server = yield* recording.server;
					const deaths = yield* Effect.forEach(players, (player) => overNewConnection(deathCount(player)));
					const { requested } = yield* Stop;

					if (end.end !== "stopped") yield* Effect.forEach(members, (member) => member.contestant.finish(Deferred.await(requested)), { concurrency: "unbounded", discard: true });

					return { ...end, server, deaths, windowEnd };
				}).pipe(Effect.onExit(() => recording.server));
			});

			const attempt = Effect.provide(
				Effect.onExit(played, () => putBack),
				rcon,
			);

			const recordFailure = (exit: Exit.Exit<unknown, unknown>) =>
				Effect.gen(function* () {
					if (Exit.isSuccess(exit)) return;
					const error = Cause.squash(exit.cause);

					const failure = Cause.hasInterruptsOnly(exit.cause)
						? INTERRUPTED
						: {
								type: error instanceof Error && "_tag" in error ? String(error._tag) : error instanceof Error ? error.name : "Defect",
								message: error instanceof Error ? error.message : String(error),
							};

					yield* writeAtomic(
						`${teamDir}/${TEAM_FILES.record}`,
						`${JSON.stringify({ run_id: stage.runId, outcome: "failed", failure, players: roster, started_at: startedAt, ended_at: yield* now }, null, 2)}\n`,
					).pipe(Effect.ignore);

					for (const member of members)
						if (yield* fs.exists(runDirOf(member)).pipe(Effect.orElseSucceed(() => false)))
							yield* Effect.flatMap(record(member, { outcome: "failed", failure }), (failed) => writeRecord(runDirOf(member), failed)).pipe(Effect.ignore);
				});

			const scored = Effect.gen(function* () {
				const { end, runS, server, deaths, windowEnd } = yield* attempt;
				const byPlayer = Object.fromEntries(Object.entries(yield* Ref.get(scores)).map(([player, scoring]) => [player, scoring.fields]));
				const team = teamFields(byPlayer);
				const rows: Array<Schema.JsonObject> = [];
				const telemetry = yield* serverTelemetryIn(teamDir);

				for (const [index, member] of members.entries()) {
					const runDir = runDirOf(member);
					const own = byPlayer[member.set.player];

					const verifier: Verifier = {
						rewards: { done: team.done ? 1.0 : 0.0, ...team.rewards },
						end,
						done: team.done,
						time_to_done_s: team.time_to_done_s,
						run_s: round(runS, 1),
						milestones: team.milestones ?? {},
						deaths: deaths[index] ?? 0,
						bench: {
							...team.bench,
							team_run: stage.runId,
							player: own === undefined ? null : { done: own.done, time_to_done_s: own.time_to_done_s, milestones: own.milestones ?? {}, rewards: own.rewards ?? {} },
						},
					};

					yield* writeVerifier(runDir, verifier);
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
					const rateLimitedCalls = report?.rateLimitedCalls ?? 0;
					const agentOutcome = report?.agentOutcome ?? null;
					// The team's game plays on while one agent waits out a rate limit or its control is out, so nothing is frozen and each outage counts against its player.
					const availability = report === undefined ? undefined : availabilityOf(report.pauses.outages, false);
					const unresumed = report?.pauses.unresumed ?? false;
					const replay = yield* runReplay(site.root, site.set, member.set.player, { start: windowStart, end: windowEnd }, runDir);
					const recordings: Types.Mutable<Scored["recordings"]> = { server, client_frames: report?.clientFrames ?? null };

					if (replay !== undefined) recordings.replay = replay;

					const validity: Types.Mutable<Validity> = {
						status: statusOf({
							optionsChanged: [],
							offWorld: startedOffWorld(telemetry, member.set.player, stage.world),
							rateLimitedCalls,
							agentOutcome,
							unresumed,
							availability,
							inputsApplied: report?.usage.inputs_applied,
						}),
						// The team's game is never frozen.
						paused_s: 0,
						unresumed_wait: unresumed,
						rate_limited_calls: rateLimitedCalls,
						agent_outcome: agentOutcome,
					};

					if (report !== undefined) {
						validity.rate_limit_waits = report.pauses.waits.count;
						validity.rate_limit_wait_s = round(report.pauses.waits.waitS, 1);
					}

					if (availability !== undefined) validity.availability = availability;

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
						agent_outcome: agentOutcome,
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

			return yield* Effect.onExit(scored, recordFailure);
		}),
	);

/**
 * Polls every player's score each `pollS` until a player's score ends the run, `seconds` have passed, every agent stopped by itself, or Ctrl-C. Times are wall-clock
 * seconds from `start`. After each poll it appends the players' new chat to the chat log and rewrites `live.json` in the team's directory, for whoever watches the run: the time played and the cap, the team's score so far,
 * each player's and its deaths, how many lines the chat log holds, and `ended`, false until the poll that ends the run, then why it ended (Ctrl-C is not written).
 */
const watchTeam = (stage: Stage, members: ReadonlyArray<Member>, scores: Ref.Ref<Record<string, Scoring>>, start: number, teamDir: string, chatHeard: Ref.Ref<number>) =>
	Effect.gen(function* () {
		const { requested } = yield* Stop;
		const elapsed = Effect.map(Clock.currentTimeMillis, (ms) => (ms - start) / 1000);
		const over = (end: string) => Effect.map(elapsed, (runS) => ({ end, runS }));

		while (true) {
			if (yield* Deferred.isDone(requested)) return yield* over("stopped");
			const tick = yield* Clock.currentTimeMillis;
			const at = yield* elapsed;
			const ended = yield* Effect.forEach(members, (member) => member.contestant.ended);
			const next: Record<string, Scoring> = {};

			for (const [player, scoring] of Object.entries(yield* Ref.get(scores))) {
				const polled = yield* Effect.result(Effect.flatMap(readPosition(player), (position) => scoring.poll(player, at, position)));

				next[player] = Result.isSuccess(polled) ? polled.success : scoring;
			}

			yield* Ref.set(scores, next);
			yield* appendChat(stage.runId, `${teamDir}/${TEAM_FILES.chat}`, chatHeard);
			const byPlayer = Object.fromEntries(Object.entries(next).map(([player, scoring]) => [player, scoring.fields]));

			const deaths = Object.fromEntries(
				yield* Effect.forEach(Object.keys(next), (player) =>
					Effect.map(
						Effect.orElseSucceed(deathCount(player), () => null),
						(count) => [player, count] as const,
					),
				),
			);

			const end = teamEnd(Object.values(next).map((scoring) => scoring.end(at))) ?? (ended.every(Boolean) ? "contestant-ended" : at >= stage.seconds ? "time" : undefined);

			const live = {
				run_id: stage.runId,
				elapsed_s: round(at, 1),
				seconds: stage.seconds,
				score: teamFields(byPlayer),
				by_player: byPlayer,
				deaths,
				ended: end ?? false,
				chat_lines: yield* countLines(`${teamDir}/${TEAM_FILES.chat}`),
			};

			yield* writeAtomic(`${teamDir}/${TEAM_FILES.live}`, `${JSON.stringify(live, null, 2)}\n`).pipe(Effect.ignore);

			if (end !== undefined) return yield* over(end);
			const wait = Math.max(0, stage.scoring.pollS * 1000 - ((yield* Clock.currentTimeMillis) - tick));

			if (yield* Effect.raceFirst(Effect.as(Deferred.await(requested), true), Effect.as(Effect.sleep(wait), false))) return yield* over("stopped");
		}
	});
