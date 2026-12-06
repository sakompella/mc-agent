import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { DEFAULT_SET, hasClient, parseSettings, settingsFile } from "../site.ts";
import { chomp, type Environment, Exit } from "./process.ts";

const SET_NAME = /^[A-Za-z0-9_]{1,16}$/;

/** The set a command of tools/mc.sh is for, with its settings as tools/mc.sh sources them. */
export interface McSet {
	readonly root: string;
	readonly name: string;
	readonly file: string;
	readonly player: string;
	/** Whether the set has a client (`hasClient` in tools/src/site.ts); without one it is a server only. */
	readonly hasClient: boolean;
	/** What the programs it starts run with: this process's environment and the set's name in LAMO_SET, which the TypeScript tools and client/linux/run.sh read. */
	readonly env: Environment;
	/** The setting `key`, empty when it is unset. */
	value(key: string): string;
}

/** The settings of `file` laid over the MC_ variables of `env`, as sourcing the file into a shell that has them does. */
const sourced = (name: string, file: string, env: Environment): ReadonlyMap<string, string> => {
	const fromEnvironment = Object.entries(env).flatMap(([key, value]) => (value !== undefined && key.startsWith("MC_") ? [[key, value] as const] : []));

	if (!existsSync(file)) return new Map(fromEnvironment);

	const fromFile = Effect.runSync(parseSettings(name, file, readFileSync(file, "utf8")).pipe(Effect.mapError((invalid) => new Exit(1, invalid.message))));

	return new Map([...fromEnvironment, ...fromFile]);
};

export interface Selected {
	readonly set: McSet;
	/** The command and its arguments, after `--set NAME`. */
	readonly args: ReadonlyArray<string>;
}

/** The set `--set NAME` names at the start of `argv`, else LAMO_SET, else the default set, and the rest of `argv`. A bad name or a named set without its file ends the script with code 2. */
export const selectSet = (root: string, argv: ReadonlyArray<string>, env: Environment): Selected => {
	const named = argv[0] === "--set";

	if (named && !argv[1]) throw new Exit(2, "--set needs a set name");

	const name = (named ? argv[1] : env["LAMO_SET"]) || DEFAULT_SET;

	if (!SET_NAME.test(name)) throw new Exit(2, `a set name is 1 to 16 letters, digits or _: ${name}`);

	const file = settingsFile(root, name);

	if (name !== DEFAULT_SET && !existsSync(file)) throw new Exit(2, `set ${name} has no settings file ${file} (keys in run/set.env.example)`);

	const settings = sourced(name, file, env);
	const value = (key: string): string => settings.get(key) ?? "";
	const playerFile = join(root, "client", "player_name.txt");

	if (!value("MC_PLAYER") && !existsSync(playerFile)) throw new Exit(1, `cat: ${playerFile}: No such file or directory`);

	const player = value("MC_PLAYER") || chomp(readFileSync(playerFile, "utf8"));

	return { set: { root, name, file, player, hasClient: hasClient(name, settings), env: { ...env, LAMO_SET: name }, value }, args: argv.slice(named ? 2 : 0) };
};

/** The setting `key` of `set`; a missing one ends the script, as the shell's `${KEY:?message}` does. */
export const required = (set: McSet, key: string, message = "parameter null or not set"): string => {
	const value = set.value(key);

	if (!value) throw new Exit(1, `${key}: ${message}`);

	return value;
};
