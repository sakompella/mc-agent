import { Rcon, type RconUnavailable } from "@lamo/tools/rcon";
import type { GameSet } from "@lamo/tools/site";
import { Clock, type Duration, Effect, type FileSystem, type PlatformError, Schema } from "effect";
import type { VerifierSpec } from "./bench-scoring.ts";
import type { Bot } from "./bench-tasks.ts";
import type { ClientNotReady } from "./client-ready.ts";
import type { PartialCleanup, Step } from "./cleanup-steps.ts";
import { seeMilestones } from "./early-game.ts";
import type { Interventions } from "./interventions.ts";
import type { PlayerOffline, UnexpectedReply } from "./replies.ts";
import type { Description, Segment } from "./run-record.ts";
import { DEFAULT_TICK_RATE } from "./run-spec.ts";
import type { Task as TaskSection } from "./run-files.ts";
import type { Scoring } from "./scoring.ts";
import type { TelemetryUnavailable } from "./telemetry.ts";
import type { TestBot, TestBots } from "./test-bots.ts";
import { type Box, OVERWORLD, PARK_POSE, type Places, type RunFailed, SPAWN_POSE, WORLD_SETTINGS } from "./world-backup.ts";
import type { TemplateChanged } from "./worlds.ts";

/** What a run plays and where (`Stage`, `Site`), and the start every stage gives its player. */

/** How long the client gets after the build, so it has the blocks before the contestant starts. */
export const SETTLE = { arena: "1 second", bench: "2 seconds" } as const;

const MAX_BURN_WAIT_MS = 12_000;

/** Bump when how bench verifiers poll changes; a task's own changes bump its revision. */
export const OVERWORLD_SPAWN = (player: string): string => `execute in ${OVERWORLD} run tp ${player} ${SPAWN_POSE}`;

/** The player still held a milestone after the clear, so a score would not be its own. */
export class StartNotClean extends Schema.TaggedError<StartNotClean>()("StartNotClean", { player: Schema.String, held: Schema.Array(Schema.String) }) {
	override get message(): string {
		return `${this.player} still has ${JSON.stringify(this.held)} after the clear`;
	}
}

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

export const runIdOf = (text: string): string => text.replace(/[^A-Za-z0-9._-]/g, "-");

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

/** Parks the set's player `main` out of the way when it does not play, then prepares each player, so the world's settings are reset before a task's rules or its mobs. */
export const preparePlayers = (main: string, players: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		if (!players.includes(main)) yield* send(`tp ${main} ${PARK_POSE}`);

		for (const player of players) yield* preparePlayer(player);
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
	/** The bench verifier its scoring polls, which a team's score is made with (`team-score.ts`); none for an arena's. */
	readonly verifierSpec?: VerifierSpec;
	readonly restoration: Description["restoration"];
	readonly scoring: Scoring;
	readonly region: Box | undefined;
	readonly plan: Interventions;
	readonly bots: ReadonlyArray<Bot>;
	/** The world-change record a freeze is marked in, so a restore after a crash unfreezes the server. */
	readonly frozenMark: string;
	readonly setUp: (runDir: string) => Effect.Effect<void, TrialError, Rcon | FileSystem.FileSystem>;
	/** Builds the world once for `players`, one alone or a team, and puts each on the start; `started` gets each test bot as soon as it is started. */
	readonly build: (players: ReadonlyArray<string>, runDir: string, started: (bot: TestBot) => Effect.Effect<void>) => Effect.Effect<void, TrialError, Rcon | FileSystem.FileSystem | TestBots>;
	/** The steps over the cleanup connection that put this kind's world back. */
	readonly putBack: (player: string) => ReadonlyArray<Step<Rcon | FileSystem.FileSystem>>;
	readonly settle: Duration.Input;
	/** Run once the contestant has started. */
	readonly started: Effect.Effect<void, RconUnavailable | TelemetryUnavailable, Rcon>;
	/** Keeps what a later segment continues from (`continuation.ts`), run before the world is put back when the run stopped short of its end; none where runs do not continue. `playedS` is the play up to the stop, the verifier's `run_s` before rounding. */
	readonly checkpoint?: (player: string, runDir: string, why: string, playedS: number) => Effect.Effect<void, TrialError, Rcon | FileSystem.FileSystem>;
	/** Where the run stands among the segments of a continued run; none for a first segment. */
	readonly segment?: Segment;
	/** The world the player plays in, as the server's telemetry names it; none where the run's validity does not check it (the arena's). */
	readonly world?: string;
}

/**
 * `stage` on a server at `rate` ticks a second: its build ends by setting the rate, before the ready probe checks the client's pace, and putting it back starts by setting 20 again,
 * so a run that fails anywhere leaves the server at the game's own rate.
 */
export const atTickRate = (stage: Stage, rate: number): Stage => ({
	...stage,
	build: (players, runDir, started) => Effect.andThen(stage.build(players, runDir, started), send(`tick rate ${rate}`)),
	putBack: (player) => [[`tick rate ${DEFAULT_TICK_RATE}`, send(`tick rate ${DEFAULT_TICK_RATE}`)], ...stage.putBack(player)],
});
