import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { parseSettings } from "../site.ts";
import { bridgeGet, healthy, playerOnline, rcon } from "../mc/game.ts";
import { type Environment, err, Exit, must, type Spawn, words } from "../mc/process.ts";

const SET_NAME = /^[A-Za-z0-9_]{1,16}$/;

/** A player's name, and the name of a set clients.sh makes. */
export const PLAYER_NAME = /^[A-Za-z0-9_]{3,16}$/;

/** The checkout clients.sh runs in, and what the programs it starts run with. */
export interface Clients {
	readonly root: string;
	/** run/sets: a settings file NAME.env and the bridge token NAME.token of each set. */
	readonly sets: string;
	readonly home: string;
	/** This process's environment with XDG_RUNTIME_DIR, which systemctl --user needs. */
	readonly env: Environment;
	/** What the units it starts run through: tools/with-env.sh and the host's environment file, as the boot units do, where the host has one. */
	readonly wrapper: ReadonlyArray<string>;
}

export const clientsOf = (root: string, env: Environment): Clients => {
	const home = env["HOME"] ?? "";
	const envFile = env["LAMO_ENV"] || join(home, "lamo", "env.sh");

	return {
		root,
		sets: join(root, "run", "sets"),
		home,
		env: { ...env, XDG_RUNTIME_DIR: env["XDG_RUNTIME_DIR"] || `/run/user/${process.getuid?.() ?? 0}` },
		wrapper: existsSync(envFile) ? [join(root, "tools", "with-env.sh"), envFile] : [],
	};
};

/** Ends clients.sh with code 2 and `reason`. */
export const die = (reason: string): Exit => new Exit(2, `clients.sh: ${reason}`);

/** `value`, which the command line must give; without it clients.sh ends as the shell's `${N:?message}` does. */
export const given = (value: string | undefined, message: string): string => {
	if (!value) throw new Exit(1, `clients.sh: ${message}`);

	return value;
};

/** The settings of a settings file's text, as tools/mc.sh reads them. */
export const settingsIn = (text: string): ReadonlyMap<string, string> => Effect.runSync(parseSettings("", "", text).pipe(Effect.mapError((invalid) => new Exit(1, `clients.sh: ${invalid.message}`))));

/** The value of `key` in the settings file `file`, empty when it is unset. */
export const get = (file: string, key: string): string => settingsIn(readFileSync(file, "utf8")).get(key) ?? "";

export const setFile = (clients: Clients, name: string): string => {
	if (!SET_NAME.test(name)) throw die(`not a set name: ${name}`);

	return join(clients.sets, `${name}.env`);
};

export const requireSet = (clients: Clients, name: string): string => {
	const file = setFile(clients, name);

	if (!existsSync(file)) throw die(`set ${name} has no settings file ${file}`);

	return file;
};

/** The settings files of the sets, by name. */
export const setFiles = (clients: Clients): ReadonlyArray<string> =>
	existsSync(clients.sets)
		? readdirSync(clients.sets)
				.filter((entry) => entry.endsWith(".env"))
				.toSorted()
				.map((entry) => join(clients.sets, entry))
		: [];

const linesOf = (clients: Clients): ReadonlyArray<string> => setFiles(clients).flatMap((file) => readFileSync(file, "utf8").split("\n"));

/** Whether some set plays as `player`. */
export const playedBy = (clients: Clients, player: string): boolean => linesOf(clients).includes(`MC_PLAYER=${player}`);

/** The lowest number from `from` that no set gives `key`. */
export const nextFree = (clients: Clients, key: string, from: number): number => {
	const used = new Set(linesOf(clients).flatMap((line) => (line.startsWith(`${key}=`) ? [(line.split("=")[1] ?? "").replaceAll('"', "")] : [])));
	let port = from;

	while (used.has(String(port))) port += 1;

	return port;
};

/** A new random password or bridge token. */
export const secret = (): string => randomBytes(32).toString("base64url");

/** Runs `command` on a Mac's host through its ssh command line (MC_CLIENT_SSH). A nonzero exit ends clients.sh. */
export const onHost = (clients: Clients, ssh: string, command: string, spawn: Omit<Spawn, "env"> = {}): Promise<string> =>
	must([...words(ssh), command], { stdout: "inherit", ...spawn, env: clients.env });

/** tools/mc.sh of this checkout, for a set. */
export const mcSh = (clients: Clients, set: string, verb: string): ReadonlyArray<string> => [join(clients.root, "tools", "mc.sh"), "--set", set, verb];

/** Whether the bridge of set `name` says its client is up. */
export const bridgeUp = async (clients: Clients, name: string): Promise<boolean> => {
	const file = setFile(clients, name);

	return healthy(await bridgeGet(`http://127.0.0.1:${get(file, "MC_CLIENT_PORT")}/health`, get(file, "MC_CLIENT_TOKEN_FILE")));
};

/** Whether `player` is in the list of set `server`'s server. */
export const joined = async (clients: Clients, server: string, player: string): Promise<boolean> => {
	const answer = await rcon(clients.root, clients.env, server, "list");

	if (!answer.ok) err(`${answer.text}\n`);

	return answer.ok && playerOnline(answer.text, player);
};

/** Runs an RCON command on set `server`'s server; a failed one ends clients.sh unless `quiet`, which ignores it. */
export const command = async (clients: Clients, server: string, text: string, quiet = false): Promise<void> => {
	const answer = await rcon(clients.root, clients.env, server, text);

	if (answer.ok || quiet) return;

	throw new Exit(1, answer.text);
};

/** Starts the server of set `server` when the idle check stopped it, before a change that needs its RCON. */
export const wakeServer = async (clients: Clients, server: string): Promise<void> => void (await must(mcSh(clients, server, "wake"), { env: clients.env, stdout: "inherit" }));

/** Holds run/clients.lock until clients.sh ends: one at a time, as the port choice and the first-run setup of the game files do not share. */
export const lock = async (clients: Clients): Promise<void> => {
	const holder = Bun.spawn(["flock", join(clients.root, "run", "clients.lock"), "sh", "-c", "echo locked && exec cat"], { env: { ...clients.env }, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
	const reader = holder.stdout.getReader();

	if ((await reader.read()).done) throw new Exit(1, "clients.sh: cannot lock run/clients.lock");

	holder.unref();
};
