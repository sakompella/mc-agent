import { dirname, join, resolve } from "node:path";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Array, Console, Context, Effect, FileSystem, Layer, Redacted, Schema } from "effect";
import { splitLines } from "@lamo/core/python-text";

export const DEFAULT_SET = "lamo";

const SET_NAME = /^[A-Za-z0-9_]{1,16}$/;

const ASSIGNMENT = /^([A-Z][A-Z0-9_]*)=(.*)$/;

const DEFAULT_BRIDGE_PORT = 8766;

const DEFAULT_SERVER_PORT = 25565;

const DEFAULT_RCON_PORT = 25575;

export class ConfigInvalid extends Schema.TaggedError<ConfigInvalid>()("ConfigInvalid", {
	set: Schema.String,
	file: Schema.String,
	key: Schema.optional(Schema.String),
	reason: Schema.String,
}) {
	override get message(): string {
		return `set ${this.set}: ${this.key === undefined ? "" : `${this.key} `}${this.reason} (${this.file})`;
	}
}

/** One set as programs on this host reach it: its player, server, RCON, bridge and the commands that reach its hosts. */
export class GameSet extends Schema.Class<GameSet>("GameSet")({
	name: Schema.String,
	player: Schema.String,
	serverHost: Schema.String,
	serverPort: Schema.Int,
	/** MC_REPLAY_PORT: the switch for replays. Paper listens on it, on the server's host, and the recording proxy takes the server port (`tools/src/replay-proxy.ts`). */
	replayPort: Schema.optional(Schema.Int),
	rconPort: Schema.Int,
	rconPassword: Schema.optional(Schema.Redacted(Schema.String)),
	/** The client's bridge and its token file; both absent for a set without a client (`hasClient`). */
	bridgeUrl: Schema.optional(Schema.String),
	bridgeTokenFile: Schema.optional(Schema.String),
	serverSsh: Schema.optional(Schema.NonEmptyArray(Schema.String)),
	clientSsh: Schema.optional(Schema.NonEmptyArray(Schema.String)),
	serverDir: Schema.optional(Schema.String),
	clientDir: Schema.optional(Schema.String),
	/** MC_CONTROL_LEASE_MS: how long the mod keeps the control session without a renewal, 1 to 5000; unset is the broker's default. */
	controlLeaseMs: Schema.optional(Schema.Int),
	/** MC_CLIENT_FAST_TICKS=true: the client starts with the mod's experimental fast ticks (`-Dlamo.experimental.fastTicks=true`, mod/README.md), for runs over 20 ticks a second; false when unset. */
	clientFastTicks: Schema.Boolean,
}) {
	get isDefault(): boolean {
		return this.name === DEFAULT_SET;
	}
}

/** Where the client of `set` logs its garbage collection, below the checkout that starts it (tools/src/make-launch-cmd.ts, client/linux/run.sh). */
export const clientGcLog = (root: string, set: GameSet): string => (set.isDefault ? join(root, "run", "logs", "client-gc.log") : join(root, "run", "client", set.player, "logs", "client-gc.log"));

/** Where the recording proxy of `set` writes each connection's replay: `replays/` in its MC_SERVER_DIR, or in the checkout `root` when that is unset, as for `tools/mc.sh`. */
export const replaySpool = (root: string, set: GameSet): string => join(set.serverDir ?? root, "replays");

/** Whether set `name` has a client: the default set always has one, any other set when it names the client's bridge port. A set without one is a server only. */
export const hasClient = (name: string, settings: Settings): boolean => name === DEFAULT_SET || Boolean(settings.get("MC_CLIENT_PORT"));

export const settingsFile = (root: string, name: string): string => (name === DEFAULT_SET ? join(root, "run", "site.env") : join(root, "run", "sets", `${name}.env`));

export interface ServerAddress {
	readonly host: string;
	readonly port: number;
}

export type Environment = Readonly<Record<string, string | undefined>>;

export type Settings = ReadonlyMap<string, string>;

const BLANK = new Set([" ", "\t", "\r", "\n"]);

/** The text of the double-quoted string that opens at `start`, as the shell reads its escapes, and the index of its closing quote. Undefined where the quote or an escape is left open. */
const doubleQuoted = (text: string, start: number): { readonly inside: string; readonly end: number } | undefined => {
	let inside = "";
	let cursor = start + 1;

	while (text.charAt(cursor) !== '"') {
		if (cursor >= text.length) return undefined;

		const next = text.charAt(cursor + 1);

		if (text.charAt(cursor) === "\\") {
			if (cursor + 1 >= text.length) return undefined;

			inside += next === '"' || next === "\\" ? next : `\\${next}`;
			cursor += 2;
		} else {
			inside += text.charAt(cursor);
			cursor += 1;
		}
	}

	return { inside, end: cursor };
};

/** The words of a shell value as the shell reads them: quotes, backslash escapes, a comment from a `#` that starts a word after the first, which is part of the `KEY=` before it. Undefined where a quote or an escape is left open. */
const shellWords = (text: string): ReadonlyArray<string> | undefined => {
	const words: Array<string> = [];
	let word: string | undefined;
	let at = 0;

	while (at < text.length) {
		const char = text.charAt(at);

		if (BLANK.has(char)) {
			if (word !== undefined) words.push(word);

			word = undefined;
			at += 1;
		} else if (char === "#" && word === undefined && at > 0) {
			break;
		} else if (char === "\\") {
			if (at + 1 >= text.length) return undefined;

			word = (word ?? "") + text.charAt(at + 1);
			at += 2;
		} else if (char === "'") {
			const end = text.indexOf("'", at + 1);

			if (end < 0) return undefined;

			word = (word ?? "") + text.slice(at + 1, end);
			at = end + 1;
		} else if (char === '"') {
			const quoted = doubleQuoted(text, at);

			if (quoted === undefined) return undefined;

			word = (word ?? "") + quoted.inside;
			at = quoted.end + 1;
		} else {
			word = (word ?? "") + char;
			at += 1;
		}
	}

	if (word !== undefined) words.push(word);

	return words;
};

/** The plain `KEY=value` lines of the settings file `file` of set `set`. Shell functions and anything else are ignored, as `bash` sources the same file; a value with an open quote is refused. */
export const parseSettings = (set: string, file: string, text: string): Effect.Effect<Settings, ConfigInvalid> =>
	Effect.gen(function* () {
		const settings = new Map<string, string>();

		for (const line of splitLines(text)) {
			const assignment = ASSIGNMENT.exec(line);

			if (assignment === null) continue;

			const [, key = "", value = ""] = assignment;
			const words = shellWords(value);

			if (words === undefined) return yield* new ConfigInvalid({ set, file, key, reason: "has an open quote or escape" });

			settings.set(key, words.length === 1 ? (words[0] ?? "") : words.join(" "));
		}

		return settings;
	});

/** The environment overrides the file, for the keys the file has and any `MC_` key. */
export const withEnvironment = (file: Settings, environment: Environment): Settings => {
	const merged = new Map(file);

	for (const [key, value] of Object.entries(environment)) {
		if (value !== undefined && (file.has(key) || key.startsWith("MC_"))) merged.set(key, value);
	}

	return merged;
};

export class Sets extends Context.Service<
	Sets,
	{
		readonly selectedName: Effect.Effect<string, ConfigInvalid>;
		readonly selected: Effect.Effect<GameSet, ConfigInvalid>;
		named(name: string): Effect.Effect<GameSet, ConfigInvalid>;
		/** Every setting of the set, the environment laid over its file. */
		settings(name: string): Effect.Effect<Settings, ConfigInvalid>;
		server(name: string): Effect.Effect<ServerAddress, ConfigInvalid>;
		readonly names: Effect.Effect<ReadonlyArray<string>>;
	}
>()("lamo/tools/Sets") {
	/** The sets of the checkout at `root`, as `environment` (the process's, with LAMO_SET naming the selected one) overrides their files. */
	static readonly layer = (root: string, environment: Environment): Layer.Layer<Sets, never, FileSystem.FileSystem> =>
		Layer.effect(
			Sets,
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const setsDir = join(root, "run", "sets");
				const fileOf = (name: string): string => settingsFile(root, name);

				const selectedName = Effect.suspend(() => {
					const name = environment["LAMO_SET"] || DEFAULT_SET;

					return SET_NAME.test(name) ? Effect.succeed(name) : Effect.fail(new ConfigInvalid({ set: name, file: "environment", key: "LAMO_SET", reason: "must be 1 to 16 letters, digits or _" }));
				});

				const settingsOf = Effect.fn("Sets.settingsOf")(function* (name: string) {
					const file = fileOf(name);
					const present = yield* fs.exists(file).pipe(Effect.orDie);

					if (!present && name !== DEFAULT_SET) {
						return yield* new ConfigInvalid({ set: name, file, reason: "has no settings file (keys in run/set.env.example)" });
					}

					const text = present ? yield* fs.readFileString(file).pipe(Effect.orDie) : "";

					return withEnvironment(yield* parseSettings(name, file, text), environment);
				});

				const portOf = (name: string, settings: Settings, key: string, fallback: number | undefined): Effect.Effect<number, ConfigInvalid> => {
					const text = settings.get(key);
					const port = text === undefined ? fallback : /^\d+$/.test(text) ? Number(text) : undefined;

					return port !== undefined && port >= 1 && port <= 65_535 ? Effect.succeed(port) : Effect.fail(new ConfigInvalid({ set: name, file: fileOf(name), key, reason: "must be a port number" }));
				};

				const server = Effect.fn("Sets.server")(function* (name: string) {
					const settings = yield* settingsOf(name);

					return { host: settings.get("MC_SERVER_HOST") ?? "127.0.0.1", port: yield* portOf(name, settings, "MC_SERVER_PORT", DEFAULT_SERVER_PORT) };
				});

				const named = Effect.fn("Sets.named")(function* (name: string) {
					const settings = yield* settingsOf(name);
					const file = fileOf(name);

					const needs = (key: string): Effect.Effect<string, ConfigInvalid> => {
						const value = settings.get(key);

						return value === undefined ? Effect.fail(new ConfigInvalid({ set: name, file, key, reason: "is required" })) : Effect.succeed(value);
					};

					const player =
						settings.get("MC_PLAYER") ||
						(yield* fs.readFileString(join(root, "client", "player_name.txt")).pipe(
							Effect.map((text) => text.trim()),
							Effect.catch(() => Effect.fail(new ConfigInvalid({ set: name, file, key: "MC_PLAYER", reason: "is not set and client/player_name.txt is unreadable" }))),
						));

					const bridge =
						name === DEFAULT_SET
							? { url: `http://127.0.0.1:${DEFAULT_BRIDGE_PORT}`, tokenFile: settings.get("MC_CLIENT_TOKEN_FILE") ?? join(root, "run", "bridge-token") }
							: hasClient(name, settings)
								? { url: `http://127.0.0.1:${yield* portOf(name, settings, "MC_CLIENT_PORT", undefined)}`, tokenFile: yield* needs("MC_CLIENT_TOKEN_FILE") }
								: undefined;

					const password = settings.get("MC_RCON_PASSWORD");

					const words = (key: string) => {
						const parts = (settings.get(key) ?? "").split(/\s+/).filter((word) => word !== "");

						return Array.isReadonlyArrayNonEmpty(parts) ? parts : undefined;
					};

					const address = yield* server(name);

					const leaseText = settings.get("MC_CONTROL_LEASE_MS");

					if (leaseText !== undefined && !(/^\d+$/.test(leaseText) && Number(leaseText) >= 1 && Number(leaseText) <= 5000)) {
						return yield* Effect.fail(new ConfigInvalid({ set: name, file, key: "MC_CONTROL_LEASE_MS", reason: "must be a whole number of milliseconds from 1 to 5000" }));
					}

					const fastTicks = settings.get("MC_CLIENT_FAST_TICKS");

					if (fastTicks !== undefined && fastTicks !== "true" && fastTicks !== "false") {
						return yield* Effect.fail(new ConfigInvalid({ set: name, file, key: "MC_CLIENT_FAST_TICKS", reason: "must be true or false" }));
					}

					return new GameSet({
						name,
						player,
						serverHost: address.host,
						serverPort: address.port,
						replayPort: settings.get("MC_REPLAY_PORT") === undefined ? undefined : yield* portOf(name, settings, "MC_REPLAY_PORT", undefined),
						rconPort: yield* portOf(name, settings, "MC_RCON_PORT", DEFAULT_RCON_PORT),
						rconPassword: password === undefined ? undefined : Redacted.make(password),
						bridgeUrl: bridge?.url,
						bridgeTokenFile: bridge?.tokenFile,
						serverSsh: words("MC_SERVER_SSH"),
						clientSsh: words("MC_CLIENT_SSH"),
						serverDir: settings.get("MC_SERVER_DIR"),
						clientDir: settings.get("MC_CLIENT_DIR"),
						controlLeaseMs: leaseText === undefined ? undefined : Number(leaseText),
						clientFastTicks: fastTicks === "true",
					});
				});

				const names = fs.readDirectory(setsDir).pipe(
					Effect.map((entries) =>
						entries
							.filter((entry) => entry.endsWith(".env"))
							.map((entry) => entry.slice(0, -".env".length))
							.filter((stem) => SET_NAME.test(stem))
							.toSorted(),
					),
					Effect.catch(() => Effect.succeed([])),
					Effect.map((stems) => [DEFAULT_SET, ...stems]),
				);

				return Sets.of({ selectedName, selected: Effect.flatMap(selectedName, named), named, settings: settingsOf, server, names });
			}),
		);
}

const printAddress = Effect.gen(function* () {
	const sets = yield* Sets;
	const name = yield* sets.selectedName;
	const { host, port } = yield* sets.server(name);

	yield* Console.log(JSON.stringify({ set: name, host, port }));
});

const fail = (message: string): Effect.Effect<void> =>
	Console.error(message).pipe(
		Effect.andThen(
			Effect.sync(() => {
				process.exitCode = 1;
			}),
		),
	);

if (import.meta.main) {
	const root = resolve(dirname(import.meta.path), "..", "..");

	const main = process.argv.slice(2).join(" ") === "address" ? printAddress.pipe(Effect.catchTag("ConfigInvalid", (error) => fail(error.message))) : fail("usage: site.ts address");

	main.pipe(Effect.provide(Sets.layer(root, process.env)), Effect.provide(BunServices.layer), BunRuntime.runMain);
}
