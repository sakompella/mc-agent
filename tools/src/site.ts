import { dirname, join, resolve } from "node:path";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Array, ConfigProvider, Console, Context, Effect, FileSystem, Layer, Redacted, Schema } from "effect";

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
	rconPort: Schema.Int,
	rconPassword: Schema.optional(Schema.Redacted(Schema.String)),
	bridgeUrl: Schema.String,
	bridgeTokenFile: Schema.String,
	serverSsh: Schema.optional(Schema.NonEmptyArray(Schema.String)),
	clientSsh: Schema.optional(Schema.NonEmptyArray(Schema.String)),
	serverDir: Schema.optional(Schema.String),
	clientDir: Schema.optional(Schema.String),
}) {
	get isDefault(): boolean {
		return this.name === DEFAULT_SET;
	}
}

/** Where the set `name` keeps its settings under the checkout at `root`. */
export const settingsFile = (root: string, name: string): string => (name === DEFAULT_SET ? join(root, "run", "site.env") : join(root, "run", "sets", `${name}.env`));

export interface ServerAddress {
	readonly host: string;
	readonly port: number;
}

export type Environment = Readonly<Record<string, string | undefined>>;

export type Settings = ReadonlyMap<string, string>;

/** The plain `KEY=value` lines of a settings file. Shell functions and anything else are ignored, as `bash` sources the same file. */
export const parseSettings = (text: string): Effect.Effect<Settings> =>
	Effect.gen(function* () {
		const settings = new Map<string, string>();

		for (const line of text.split("\n")) {
			const key = ASSIGNMENT.exec(line)?.[1];

			if (key === undefined) continue;

			const node = yield* ConfigProvider.fromDotEnvContents(line, { preserveEmptyStrings: true }).load([key]);

			if (node?._tag === "Value") settings.set(key, node.value);
		}

		return settings;
	}).pipe(Effect.orDie);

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

					return SET_NAME.test(name)
						? Effect.succeed(name)
						: Effect.fail(new ConfigInvalid({ set: name, file: "environment", key: "LAMO_SET", reason: "must be 1 to 16 letters, digits or _" }));
				});

				const settingsOf = Effect.fn("Sets.settingsOf")(function* (name: string) {
					const file = fileOf(name);
					const present = yield* fs.exists(file).pipe(Effect.orDie);

					if (!present && name !== DEFAULT_SET) {
						return yield* new ConfigInvalid({ set: name, file, reason: "has no settings file (keys in run/set.env.example)" });
					}

					const text = present ? yield* fs.readFileString(file).pipe(Effect.orDie) : "";

					return withEnvironment(yield* parseSettings(text), environment);
				});

				const portOf = (name: string, settings: Settings, key: string, fallback: number | undefined): Effect.Effect<number, ConfigInvalid> => {
					const text = settings.get(key);
					const port = text === undefined ? fallback : /^\d+$/.test(text) ? Number(text) : undefined;

					return port !== undefined && port >= 1 && port <= 65_535
						? Effect.succeed(port)
						: Effect.fail(new ConfigInvalid({ set: name, file: fileOf(name), key, reason: "must be a port number" }));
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
							: {
									url: `http://127.0.0.1:${yield* portOf(name, settings, "MC_CLIENT_PORT", undefined)}`,
									tokenFile: yield* needs("MC_CLIENT_TOKEN_FILE"),
								};

					const password = settings.get("MC_RCON_PASSWORD");

					const words = (key: string) => {
						const parts = (settings.get(key) ?? "").split(/\s+/).filter((word) => word !== "");

						return Array.isReadonlyArrayNonEmpty(parts) ? parts : undefined;
					};

					const address = yield* server(name);

					return new GameSet({
						name,
						player,
						serverHost: address.host,
						serverPort: address.port,
						rconPort: yield* portOf(name, settings, "MC_RCON_PORT", DEFAULT_RCON_PORT),
						rconPassword: password === undefined ? undefined : Redacted.make(password),
						bridgeUrl: bridge.url,
						bridgeTokenFile: bridge.tokenFile,
						serverSsh: words("MC_SERVER_SSH"),
						clientSsh: words("MC_CLIENT_SSH"),
						serverDir: settings.get("MC_SERVER_DIR"),
						clientDir: settings.get("MC_CLIENT_DIR"),
					});
				});

				const names = fs.readDirectory(setsDir).pipe(
					Effect.map((entries) => entries.filter((entry) => entry.endsWith(".env")).map((entry) => entry.slice(0, -".env".length)).filter((stem) => SET_NAME.test(stem)).toSorted()),
					Effect.catch(() => Effect.succeed([])),
					Effect.map((stems) => [DEFAULT_SET, ...stems]),
				);

				return Sets.of({ selectedName, selected: Effect.flatMap(selectedName, named), named, server, names });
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

	const main =
		process.argv.slice(2).join(" ") === "address"
			? printAddress.pipe(Effect.catchTag("ConfigInvalid", (error) => fail(error.message)))
			: fail("usage: site.ts address");

	main.pipe(Effect.provide(Sets.layer(root, process.env)), Effect.provide(BunServices.layer), BunRuntime.runMain);
}
