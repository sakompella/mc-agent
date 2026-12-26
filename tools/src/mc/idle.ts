import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Option, Schema } from "effect";
import { lockAll } from "../flock.ts";
import { ARENA_LOCK, changedAt, idleDir, IDLE_FILES, markUsed, serverRunDir, touch } from "../server-use.ts";
import { DEFAULT_SET } from "../site.ts";
import { clientSide } from "./client.ts";
import { bridgeGet, playersOnline, rcon } from "./game.ts";
import { type Environment, err, Exit, out, run, waitFor } from "./process.ts";
import { runCommand, serverSide } from "./server.ts";
import { type McSet, selectSet, SET_NAME } from "./settings.ts";
import { enabledUnit, manageUnit, unitMemory } from "./units.ts";

/** Minutes between two idle checks: the timer of tools/src/boot-units.ts. */
export const CHECK_EVERY_MIN = 5;

/** With no check for this long (the timer was off, the host slept) nobody watched the server, so the count starts again. */
const UNWATCHED_MIN = 3 * CHECK_EVERY_MIN;

/** Minutes unused before a stop, where the set's MC_IDLE_STOP_MINUTES does not say. */
const DEFAULT_LIMIT_MIN = 60;

const MINUTE_MS = 60_000;

/** A Paper server that belongs to a set of this checkout, and every set that plays on it, the owner first. */
export interface SharedServer {
	readonly owner: McSet;
	readonly sets: ReadonlyArray<McSet>;
	/** Its `idleDir`. */
	readonly dir: string;
}

const named = (root: string, env: Environment, name: string): McSet => selectSet(root, ["--set", name], env).set;

const setNames = (root: string): ReadonlyArray<string> => {
	const dir = join(root, "run", "sets");
	const files = existsSync(dir) ? readdirSync(dir).filter((file) => file.endsWith(".env")) : [];

	return [
		DEFAULT_SET,
		...files
			.map((file) => file.slice(0, -".env".length))
			.filter((name) => SET_NAME.test(name))
			.toSorted(),
	];
};

/** The server that set `name` plays on, its own or the one of its MC_PLAYER_OF; undefined when that server is on another host. */
export const sharedServer = (root: string, env: Environment, name: string): SharedServer | undefined => {
	const ownerName = named(root, env, name).value("MC_PLAYER_OF") || name;
	const owner = named(root, env, ownerName);

	const dir = idleDir(root, { serverDir: owner.value("MC_SERVER_DIR") || undefined, overSsh: owner.value("MC_SERVER_SSH") !== "" });

	if (dir === undefined) return undefined;

	const players = setNames(root)
		.flatMap((each) => (each === ownerName ? [] : [named(root, env, each)]))
		.filter((set) => set.value("MC_PLAYER_OF") === ownerName);

	return { owner, sets: [owner, ...players], dir };
};

/** The servers of this checkout that run on this host, as the sets' files say: a server setting in this process's environment would override every set's at once. */
export const serversHere = (root: string, env: Environment): ReadonlyArray<SharedServer> => {
	const ofFiles = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("MC_")));

	return setNames(root)
		.filter((name) => !named(root, ofFiles, name).value("MC_PLAYER_OF"))
		.flatMap((name) => sharedServer(root, ofFiles, name) ?? []);
};

const say = (server: SharedServer, text: string): void => out(`${server.owner.name}: ${text}\n`);

const ask = (server: SharedServer, command: string) => rcon(server.owner.root, server.owner.env, server.owner.name, command);

const isRunning = async (server: SharedServer): Promise<boolean> => {
	const status = serverSide(server.owner).runSh("status");

	return (await run(status.argv, { env: status.env, stdout: "ignore" })).code === 0;
};

const arenaLock = ({ owner }: SharedServer): string =>
	join(serverRunDir(owner.root, { serverHost: owner.value("MC_SERVER_HOST") || "127.0.0.1", serverPort: Number(owner.value("MC_SERVER_PORT") || "25565") }), ARENA_LOCK);

/** The lock a caller holds around live work on a set (RUNBOOK.md, "Team runs"): `flock -o ~/lamo/tmp/live-SET.lock COMMAND`. A command that waits its turn waits on it too. */
const liveLock = (set: McSet): string => join(set.env["LAMO"] || join(set.env["HOME"] || homedir(), "lamo"), "tmp", `live-${set.name}.lock`);

const ControlStatus = Schema.fromJsonString(Schema.Struct({ nowMs: Schema.Number, lease: Schema.optionalKey(Schema.NullOr(Schema.Struct({ expiresAtMs: Schema.Number }))) }));

/** Why the client of `set` counts as in use: a program holds its control session, or its player is on the server and its bridge does not say. */
const clientUse = async (set: McSet, isOnline: boolean): Promise<string | undefined> => {
	const tokenFile = set.value("MC_CLIENT_TOKEN_FILE") || (set.name === DEFAULT_SET ? join(set.root, "run", "bridge-token") : join(set.root, "run", "client", set.player, "bridge-token"));
	const answer = await bridgeGet(`http://127.0.0.1:${set.value("MC_CLIENT_PORT") || "8766"}/control/status`, tokenFile);
	const status = Schema.decodeUnknownOption(ControlStatus)(answer.body);

	if (Option.isNone(status)) return isOnline ? `cannot tell: ${set.player} is on the server and its bridge does not say whether an agent controls it` : undefined;

	const { lease, nowMs } = status.value;

	return lease && lease.expiresAtMs > nowMs ? `an agent controls ${set.player}` : undefined;
};

type Use = { readonly inUse: string } | { readonly online: ReadonlyArray<string> };

/** Whether somebody plays on the server. The sets' own hidden clients are always connected, so they count only while an agent controls them. */
const useOf = async (server: SharedServer): Promise<Use> => {
	const list = await ask(server, "list");
	const online = list.ok ? playersOnline(list.text) : undefined;

	if (online === undefined) return { inUse: `cannot tell: the server does not list its players (${list.text.trim()})` };

	const clients = server.sets.filter((set) => set.hasClient);
	const guest = online.find((player) => !clients.some((set) => set.player === player));

	if (guest !== undefined) return { inUse: `${guest} is on the server` };

	const use = (await Promise.all(clients.map((set) => clientUse(set, online.includes(set.player))))).find((each) => each !== undefined);

	if (use !== undefined) return { inUse: use };

	return { online };
};

const limitOf = (set: McSet): number => {
	const text = set.value("MC_IDLE_STOP_MINUTES");

	if (text === "") return DEFAULT_LIMIT_MIN;

	if (!/^\d+(\.\d+)?$/.test(text)) throw new Exit(1, `set ${set.name}: MC_IDLE_STOP_MINUTES must be a number of minutes, 0 for never: ${text}`);

	return Number(text);
};

const minutes = (ms: number): string => (ms / MINUTE_MS).toFixed(1);

const Stopped = Schema.fromJsonString(Schema.Struct({ clients: Schema.Array(Schema.String) }));

const note = (server: SharedServer, event: Readonly<Record<string, string | number | ReadonlyArray<string>>>): void =>
	appendFileSync(join(server.dir, IDLE_FILES.log), `${JSON.stringify({ at: new Date().toISOString(), set: server.owner.name, ...event })}\n`);

/** Runs one step of a stop or a start. A failed one is reported and the rest goes on. */
const attempt = async (what: string, step: () => Promise<string | void>): Promise<ReadonlyArray<string>> => {
	try {
		await step();

		return [];
	} catch (failure) {
		if (!(failure instanceof Exit)) throw failure;

		err(`${what} failed (exit ${failure.code}) ${failure.message}\n`);

		return [what];
	}
};

/** Saves the worlds, then stops the clients, the tunnels, the server and the recording proxy, in that order, so the proxy finishes the clients' replays. */
const stopStack = async (server: SharedServer, reason: string): Promise<void> => {
	const { owner, sets } = server;
	const saved = await ask(server, "save-all flush");

	if (!saved.ok || !saved.text.includes("Saved the game")) {
		note(server, { event: "left-running", reason: `the worlds were not saved: ${saved.text.trim()}` });

		return say(server, `left running: the worlds were not saved (${saved.text.trim()})`);
	}

	// The save can take a while: somebody may have joined meanwhile.
	const use = await useOf(server);

	if ("inUse" in use) {
		markUsed(server.dir);

		return say(server, `in use: ${use.inUse}`);
	}

	const started = Date.now();
	const memory = await unitMemory(sets);
	// A client on another host is stopped only when it is connected: that host may be asleep.
	const clients = sets.filter((set) => set.hasClient && (!set.value("MC_CLIENT_SSH") || use.online.includes(set.player)));

	writeFileSync(join(server.dir, IDLE_FILES.stopped), `${JSON.stringify({ at: new Date().toISOString(), reason, clients: clients.map((set) => set.name) })}\n`);

	const failed: Array<string> = [];

	for (const set of clients) failed.push(...(await attempt(`stopping the client of ${set.name}`, async () => (await clientSide(set)).stop())));

	for (const set of sets) failed.push(...(await attempt(`stopping the tunnel of ${set.name}`, () => manageUnit(set, "tunnel", "stop"))));

	failed.push(...(await attempt("stopping the server's unit", () => manageUnit(owner, "server", "stop"))));
	// Ends a server that was started outside its unit; "not running" after the unit's.
	failed.push(...(await attempt("stopping the server", () => runCommand(serverSide(owner).runSh("stop"), { stdout: "ignore" }))));
	failed.push(...(await attempt("stopping the recording proxy", () => manageUnit(owner, "replay", "stop"))));

	if (await isRunning(server)) failed.push("the server still runs");

	const seconds = Math.round((Date.now() - started) / 1000);

	note(server, { event: "stopped", reason, clients: clients.map((set) => set.name), took_s: seconds, ram_mb: memory.ramMb, swap_mb: memory.swapMb, failed });
	say(server, `stopped in ${seconds} s: ${reason}; it used ${memory.ramMb} MB of memory and ${memory.swapMb} MB of swap${failed.length > 0 ? `; failed: ${failed.join(", ")}` : ""}`);
};

/**
 * One idle check of `server`: stops its stack once nothing has used it for the set's limit. It holds the arena lock, each set's live lock, the server's run lock and the stack lock from before it
 * looks until the stack is down, so a run that starts meanwhile waits for them and then finds the stack stopped, and wakes it. Whatever it cannot tell counts as use.
 */
export const checkIdle = async (server: SharedServer): Promise<void> => {
	const limit = limitOf(server.owner);

	if (limit === 0) return say(server, "never stopped (MC_IDLE_STOP_MINUTES=0)");

	if (!(await isRunning(server))) return say(server, "not running");

	const checked = changedAt(join(server.dir, IDLE_FILES.lastCheck));
	const used = changedAt(join(server.dir, IDLE_FILES.lastUsed));

	touch(server.dir, IDLE_FILES.lastCheck);

	const held = lockAll([arenaLock(server), ...server.sets.map(liveLock), join(server.dir, IDLE_FILES.runLock), join(server.dir, IDLE_FILES.stackLock)]);

	if ("heldElsewhere" in held) {
		markUsed(server.dir);

		return say(server, `in use: ${held.heldElsewhere} is held`);
	}

	try {
		const use = await useOf(server);

		if ("inUse" in use) {
			markUsed(server.dir);

			return say(server, `in use: ${use.inUse}`);
		}

		const now = Date.now();

		if (used === undefined || checked === undefined || now - checked > UNWATCHED_MIN * MINUTE_MS) {
			markUsed(server.dir);

			return say(server, "unused; not watched until now, so counting from here");
		}

		const startedAt = changedAt(join(serverSide(server.owner).dir, "server", "run.pid")) ?? now;
		const unused = now - Math.max(changedAt(join(server.dir, IDLE_FILES.lastUsed)) ?? now, startedAt);

		if (unused < limit * MINUTE_MS) return say(server, `unused for ${minutes(unused)} of ${limit} min`);

		await stopStack(server, `unused for ${minutes(unused)} min (limit ${limit}): no run or live lock held, no other player on, no agent in control`);
	} finally {
		held.release();
	}
};

const lockStack = async (server: SharedServer): Promise<() => void> => {
	const path = join(server.dir, IDLE_FILES.stackLock);

	for (let tries = 0; ; tries += 1) {
		const held = lockAll([path]);

		if ("release" in held) return held.release;

		if (tries === 0) err(`waiting for another start or stop of ${server.owner.name}'s stack\n`);

		await Bun.sleep(200);
	}
};

/** Forgets that the idle check stopped the stack: it was taken down on purpose, so no run starts it. */
export const forgetIdleStop = (server: SharedServer): void => rmSync(join(server.dir, IDLE_FILES.stopped), { force: true });

/**
 * Notes a use of the server and, when the idle check stopped its stack, starts what it stopped; `joined` waits for the player of a set. Does nothing to any other stack.
 * A client that does not start, such as one on a host that sleeps, fails nobody else's run: a run checks and restarts the clients it plays through itself.
 */
export const wake = async (server: SharedServer, joined: (set: McSet) => Promise<void>): Promise<void> => {
	const release = await lockStack(server);

	try {
		markUsed(server.dir);

		const file = join(server.dir, IDLE_FILES.stopped);

		if (!existsSync(file)) return;

		const { owner, sets } = server;
		const { clients } = Schema.decodeUnknownSync(Stopped)(readFileSync(file, "utf8"));
		const started = Date.now();

		say(server, "starting the stack the idle check stopped");

		if ((await enabledUnit(owner, "server")) !== undefined) await manageUnit(owner, "server", "start");
		else if (!(await isRunning(server))) await runCommand(serverSide(owner).runSh("start"), { stdout: "inherit" });

		if (!(await waitFor(240, "server RCON", async () => (await ask(server, "list")).ok))) throw new Exit(1);

		await manageUnit(owner, "replay", "start");

		const failed: Array<string> = [];

		for (const set of sets) failed.push(...(await attempt(`starting the tunnel of ${set.name}`, () => manageUnit(set, "tunnel", "start"))));

		for (const set of sets.filter((each) => clients.includes(each.name))) {
			failed.push(
				...(await attempt(`starting the client of ${set.name}`, async () => {
					const client = await clientSide(set);

					await client.prepare();
					await client.start();
					await joined(set);
				})),
			);
		}

		rmSync(file);
		markUsed(server.dir);
		note(server, { event: "started", clients, took_s: Math.round((Date.now() - started) / 1000), failed });
	} finally {
		release();
	}
};
