import type { Bridge } from "@lamo/tools/bridge";
import { Rcon, type RconUnavailable } from "@lamo/tools/rcon";
import type { Remote } from "@lamo/tools/remote";
import { Clock, Effect, type FileSystem, Schema, type Scope } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type { AgentPauses } from "./availability.ts";
import type { ClientNotReady } from "./client-ready.ts";
import { GameConnection, overNewConnection } from "./game.ts";
import { PlayerOffline, UnexpectedReply } from "./replies.ts";
import type { ClientReady, Reconcile } from "./run-record.ts";
import { type Agent, type AgentSettings, agentRecord, type Scored, UNKNOWN_CLIENT, type Usage } from "./run-files.ts";
import type { RunFailed } from "./world-backup.ts";

export type Client = NonNullable<Scored["description"]>["client"];

export type ManifestRead = NonNullable<NonNullable<Scored["description"]>["agent_manifest"]>;

/** What an agent's records say of its run, for the run record's usage and validity. */
export interface AgentReport {
	readonly usage: Usage;
	readonly agentOutcome: string | null;
	readonly rateLimitedCalls: number;
	readonly pauses: AgentPauses;
	readonly clientFrames: { readonly [key: string]: number } | null;
	readonly code: Scored["code"];
}

/** What a contestant's steps may need. */
export type Needs = FileSystem.FileSystem | GameConnection | Bridge | Remote | ChildProcessSpawner.ChildProcessSpawner;

/** Whoever plays a task: an agent the evaluator runs, or a human at the game. One per attempt. */
export interface Contestant {
	readonly kind: Agent["name"];
	readonly label: string;
	readonly player: string;
	/** Held for the whole run, before the player is touched: lets the contestant onto the server and has it there. */
	readonly admitted: (objective: string) => Effect.Effect<void, RconUnavailable | UnexpectedReply | PlayerOffline, Scope.Scope | Rcon | Needs>;
	/** The client it plays through, as that client reports itself before the run starts. */
	readonly client: Effect.Effect<Client, never, Needs>;
	/** Checks, before the set-up, that its client ticks, is in the server's player list and takes a no-op input, restarting it and trying again when it does not: the agent's through the set's bridge (`client-ready.ts`); a person's is their own. */
	readonly ticking: Effect.Effect<void, ClientNotReady | RconUnavailable | UnexpectedReply, Needs>;
	/** Brings its client to the game screen after the set-up and checks it serves fresh frames, restarting it and trying again when it does not: the agent's through the set's bridge (`client-ready.ts`); a person sees to their own. */
	readonly ready: Effect.Effect<void, ClientNotReady, Needs>;
	/** What those probes found, for the run record; null for a person, and for an agent whose probe never ran. */
	readonly clientReady: Effect.Effect<ClientReady | null>;
	readonly start: (objective: string, seconds: number, runDir: string) => Effect.Effect<void, RunFailed, Scope.Scope | Needs>;
	/** The file its `rate-limit-wait` and `rate-limit-resume` lines go to (`pause.ts`). */
	readonly pauseEvents: (runDir: string) => string;
	/** Whether it stopped on its own. */
	readonly ended: Effect.Effect<boolean>;
	/** The run is over and scored: lets it end by itself, after an agent's post-run turn, or until `cut` (Ctrl-C) ends the wait. */
	readonly finish: (cut: Effect.Effect<void>) => Effect.Effect<void>;
	readonly stop: Effect.Effect<void, never, Needs>;
	/** SIGKILL to an agent's process group, then `reconcile` of its run (`interventions.ts`); none for a human. */
	readonly kill: Effect.Effect<typeof Reconcile.Type, never, Needs> | undefined;
	/** Who played, as far as the run got. */
	readonly agent: (runDir: string) => Effect.Effect<Agent, never, Needs>;
	/** What its agent runs with, as fixed when `start` returned; null when no agent runs. */
	readonly settings: Effect.Effect<AgentSettings | null>;
	readonly manifest: Effect.Effect<ManifestRead | null>;
	/** The agent's runtime process and the workspace its sandbox containers mount, once it started; null for a human. */
	readonly process: Effect.Effect<{ readonly pid: number; readonly workspace: string } | null>;
	/** Its records' counts, after the arena is restored; none for a human. Fails when an agent left no score. */
	readonly report: (runDir: string) => Effect.Effect<AgentReport | undefined, RunFailed, Needs>;
}

const TEST_NAME = /^human_[a-z0-9]{1,10}$/;

const JOIN_WAIT_MS = 300_000;

export class NotATestName extends Schema.TaggedError<NotATestName>()("NotATestName", { player: Schema.String }) {
	override get message(): string {
		return (
			`--human takes a test name, not ${JSON.stringify(this.player)}: human_ and 1 to 10 lowercase letters or digits, for example human_a. ` +
			"A run clears the player's inventory and advancements and does not restore them, so a real player's name would lose their progress."
		);
	}
}

const send = (command: string) => Rcon.use((rcon) => rcon.command(command));

export const isOnline = (player: string) =>
	Effect.flatMap(send(`execute if entity @a[name=${player}]`), (reply): Effect.Effect<boolean, UnexpectedReply> => {
		if (reply.startsWith("Test passed")) return Effect.succeed(true);

		if (reply.startsWith("Test failed")) return Effect.succeed(false);

		return Effect.fail(new UnexpectedReply({ what: `whether ${player} is online`, reply }));
	});

/** The names in the reply to `whitelist list`: "There are 2 whitelisted players: a, b" or "There are no whitelisted players". */
export const whitelistedIn = (reply: string): ReadonlyArray<string> => {
	const colon = reply.indexOf(":");

	return colon < 0
		? []
		: reply
				.slice(colon + 1)
				.split(",")
				.map((name) => name.trim())
				.filter((name) => name !== "");
};

/** `names` are on the whitelist for the scope, and those that were not on it come off at its end, over a new connection. */
export const whitelisted = (names: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const listed = whitelistedIn(yield* send("whitelist list"));
		const added = names.filter((name) => !listed.includes(name));

		// Before the adds: the server may have taken one whose reply a stop cuts off.
		yield* Effect.addFinalizer(() =>
			overNewConnection(Effect.forEach(added, (name) => send(`whitelist remove ${name}`), { discard: true })).pipe(
				Effect.catch((error) => Effect.logError(`whitelist remove failed, ${added.join(", ")} still whitelisted: ${error.message}`)),
			),
		);
		yield* Effect.forEach(added, (name) => send(`whitelist add ${name}`), { discard: true });
	});

/**
 * A person at the game, as a test name: a run clears the player's inventory and advancements and does not give them back. The server is
 * offline-mode, so the run whitelists the name, says how to join, and starts once the name is on the server.
 */
export const human = (player: string, server: { readonly host: string; readonly port: number }): Effect.Effect<Contestant, NotATestName> =>
	TEST_NAME.test(player)
		? Effect.succeed({
				kind: "human",
				label: "human",
				player,
				admitted: (objective) =>
					Effect.gen(function* () {
						yield* whitelisted([player]);
						yield* Effect.logInfo(
							`Connect to the server at ${server.host}:${server.port} with the username ${player} (offline mode: no account needed, any launcher, Minecraft 1.21.11).\n` +
								`The objective: ${objective}\n` +
								"The run starts when you are on the server. It clears your inventory and advancements, puts you in survival, and ends when you have it, when the time is up, or at Ctrl-C.",
						);
						const waited = yield* Clock.currentTimeMillis;

						while (!(yield* isOnline(player))) {
							if ((yield* Clock.currentTimeMillis) - waited >= JOIN_WAIT_MS) return yield* new PlayerOffline({ player, reply: `did not join within ${JOIN_WAIT_MS / 1000} s` });
							yield* Effect.sleep("1 second");
						}

						yield* send(`tellraw ${player} ${JSON.stringify({ text: `Objective: ${objective} The run ends when you have it, or at the time limit.`, color: "yellow" })}`);
					}),
				client: Effect.succeed(UNKNOWN_CLIENT),
				ticking: Effect.void,
				ready: Effect.void,
				clientReady: Effect.succeed(null),
				start: (objective, seconds) => Effect.logInfo(`${player}: ${objective}  (${seconds} s; Ctrl-C ends it early)`),
				pauseEvents: (runDir) => `${runDir}/events.jsonl`,
				ended: Effect.succeed(false),
				finish: () => Effect.void,
				stop: Effect.void,
				kill: undefined,
				agent: () => Effect.succeed(agentRecord({ name: "human", label: "human", cmd: [], args: [], sourceFrameSize: null, agentDir: null, manifest: null })),
				settings: Effect.succeed(null),
				manifest: Effect.succeed(null),
				process: Effect.succeed(null),
				report: () => Effect.succeed(undefined),
			})
		: Effect.fail(new NotATestName({ player }));
