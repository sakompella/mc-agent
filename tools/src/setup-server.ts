import { createHash } from "node:crypto";
import { BlockList, isIP } from "node:net";
import { join, resolve } from "node:path";
import { Array as Arr, Console, Effect, FileSystem, Option, Schema } from "effect";
import { Argument, Command } from "effect/cli";
import { Sets, type Settings } from "./site.ts";
import { CHECKOUT, fail, runTool, ToolFailed } from "./tool.ts";

const TOOL = "setup";

const PLACEHOLDER = /\$(?:(\$)|([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})/g;

const LINE_BREAK = /\r\n|\n|\r/;

const SECRET_MODE = 0o600;

const DEFAULT_MAX_PLAYERS = "4";

const BLUEMAP_ALLOWED = (() => {
	const list = new BlockList();

	list.addSubnet("127.0.0.0", 8, "ipv4");
	list.addSubnet("100.64.0.0", 10, "ipv4");
	list.addAddress("::1", "ipv6");
	list.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");

	return list;
})();

/** The value as java.util.Properties.store writes it, which is how Paper rewrites server.properties. */
export const propertiesEscape = (value: string): string => value.replace(/[\\:=#!]|^ /g, (character) => `\\${character}`);

/** The `$NAME` and `${NAME}` placeholders of `template` filled from `lookup`; `$$` is one `$`. */
export const substitute = (template: string, lookup: (name: string) => string | undefined): Effect.Effect<string, ToolFailed> =>
	Effect.gen(function* () {
		const missing = [...template.matchAll(PLACEHOLDER)].flatMap((match) => Arr.ensure(match[2] ?? match[3] ?? [])).find((name) => lookup(name) === undefined);

		if (missing !== undefined) return yield* fail(TOOL, `${missing} is not set (put it in run/site.env)`);

		if (template.replaceAll(PLACEHOLDER, "").includes("$")) return yield* fail(TOOL, "a template has a stray $");

		return template.replaceAll(PLACEHOLDER, (_whole, dollar: string | undefined, bare: string | undefined, braced: string | undefined) => dollar ?? lookup(bare ?? braced ?? "") ?? "");
	});

/** The UUID an offline-mode server gives a player name (the one Java's UUID.nameUUIDFromBytes makes). */
export const offlineUuid = (name: string): string => {
	const bytes = createHash("md5").update(`OfflinePlayer:${name}`).digest();

	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x30;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

	const hex = bytes.toString("hex");

	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

const WhitelistEntry = Schema.Struct({ uuid: Schema.String, name: Schema.String });

type WhitelistEntry = Schema.Schema.Type<typeof WhitelistEntry>;

/** `entries` with each of `names` added that is not in them already; entries added by other means stay. */
export const withPlayers = (entries: ReadonlyArray<WhitelistEntry>, names: ReadonlyArray<string>): ReadonlyArray<WhitelistEntry> => {
	const known = new Set(entries.map((entry) => entry.uuid));

	return [...entries, ...names.flatMap((name) => (known.has(offlineUuid(name)) ? [] : [{ uuid: offlineUuid(name), name }]))];
};

/** The `key=value` lines of a properties file that are not comments. */
export const properties = (text: string): ReadonlyMap<string, string> =>
	new Map(
		text
			.split(LINE_BREAK)
			.filter((line) => line.includes("=") && !line.startsWith("#"))
			.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const),
	);

const partsOf = (path: string): ReadonlyArray<string> => path.split("/");

const byParts = (left: string, right: string): number => {
	const [one, other] = [partsOf(left), partsOf(right)];

	for (const [at, part] of one.entries()) {
		const against = other[at];

		if (against === undefined) return 1;

		if (part !== against) return part < against ? -1 : 1;
	}

	return one.length === other.length ? 0 : -1;
};

/** The MC_SERVER_RUNTIME that runs Paper's JVM in a Linux container of Apple's `container` CLI on a Mac (server/run.sh). */
const APPLE_CONTAINER = "apple-container";

/** Where Paper and BlueMap listen in an Apple Container: every interface of the container, whose ports server/run.sh publishes on MC_SERVER_HOST. */
const CONTAINER_INTERFACES = "0.0.0.0";

/** Whether the set's server runs in an Apple Container; MC_SERVER_RUNTIME is that or unset. */
const inAppleContainer = (values: Settings): Effect.Effect<boolean, ToolFailed> => {
	const runtime = values.get("MC_SERVER_RUNTIME") ?? "";

	if (runtime !== "" && runtime !== APPLE_CONTAINER) return fail(TOOL, `MC_SERVER_RUNTIME must be ${APPLE_CONTAINER} or unset, not ${JSON.stringify(runtime)}`);

	return Effect.succeed(runtime === APPLE_CONTAINER);
};

/** Where BlueMap's web server listens: the address the set's game server uses, which must be loopback or tailnet, on MC_BLUEMAP_PORT or the set's game port offset from 8100. */
const bluemapListener = (values: Settings): Effect.Effect<{ readonly host: string; readonly port: number }, ToolFailed> =>
	Effect.gen(function* () {
		const host = values.get("MC_SERVER_HOST");

		if (host === undefined) return yield* fail(TOOL, "MC_SERVER_HOST is not set (put it in run/site.env)");

		const family = isIP(host) === 6 ? "ipv6" : "ipv4";

		if (isIP(host) === 0) return yield* fail(TOOL, `${JSON.stringify(host)} does not appear to be an IPv4 or IPv6 address`);

		if (!BLUEMAP_ALLOWED.check(host, family)) return yield* fail(TOOL, "BlueMap requires a loopback or tailnet MC_SERVER_HOST");

		const serverPort = values.get("MC_SERVER_PORT");
		const given = values.get("MC_BLUEMAP_PORT") ?? (serverPort === undefined ? undefined : String(8100 + Number(serverPort) - 25565));

		if (given === undefined) return yield* fail(TOOL, "MC_SERVER_PORT is not set (put it in run/site.env)");

		const port = Number(given);

		if (!Number.isInteger(port) || port < 1 || port > 65_535) return yield* fail(TOOL, "MC_BLUEMAP_PORT must be between 1 and 65535");

		return { host: isIP(host) === 6 ? new URL(`http://[${host}]/`).hostname.slice(1, -1) : host, port };
	});

const BLUEMAP_MAP = /^plugins\/BlueMap\/maps\//;

const MAP_WORLD = /^world:\s*"([^"]+)"/m;

/** Whether `relative` is a BlueMap map config whose world has no folder in `serverDir` yet: BlueMap lists such a map but cannot load it. */
const missingMapWorld = (fs: FileSystem.FileSystem, serverDir: string, relative: string, text: string) =>
	Effect.gen(function* () {
		const world = BLUEMAP_MAP.test(relative) ? MAP_WORLD.exec(text)?.[1] : undefined;

		if (world === undefined || !(yield* fs.exists(join(serverDir, world)))) return world !== undefined;

		return (yield* fs.stat(join(serverDir, world))).type !== "Directory";
	});

/** Writes `data` unless the file has it already; a secret file is created with its mode, never readable by others. Whether it wrote. */
const writeIfChanged = (fs: FileSystem.FileSystem, path: string, data: Uint8Array, mode?: number) =>
	Effect.gen(function* () {
		const present = yield* fs.exists(path);

		if (present && Buffer.from(yield* fs.readFile(path)).equals(data)) return false;

		yield* fs.makeDirectory(resolve(path, ".."), { recursive: true });
		yield* fs.writeFile(path, data, mode === undefined ? undefined : { mode });

		if (mode !== undefined) yield* fs.chmod(path, mode);

		return true;
	});

/** The tracked files and their place in a server directory: spigot.yml, eula.txt, config/ and plugin-config/ (as plugins/). */
const trackedCopies = (fs: FileSystem.FileSystem, source: string) =>
	Effect.gen(function* () {
		const copies: Array<readonly [string, string]> = [
			["spigot.yml", "spigot.yml"],
			["eula.txt", "eula.txt"],
		];

		for (const [folder, base] of [
			["config", "config"],
			["plugin-config", "plugins"],
		] as const) {
			const found = yield* fs.readDirectory(join(source, folder), { recursive: true });
			const files = yield* Effect.filter(found.toSorted(byParts), (relative) => Effect.map(fs.stat(join(source, folder, relative)), (info) => info.type === "File"));

			copies.push(...files.map((relative) => [`${folder}/${relative}`, `${base}/${relative}`] as const));
		}

		return copies;
	});

/** Brings `serverDir` up to date from the tracked setup in `source` (the checkout's server/) and `values`. Returns the files it wrote or, for a BlueMap map whose world folder is missing, removed. */
export const setupServer = (source: string, serverDir: string, values: Settings) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const listener = yield* bluemapListener(values);
		const container = yield* inAppleContainer(values);
		const wrote: Array<string> = [];

		const bluemap = new Map([
			["BLUEMAP_HOST", JSON.stringify(container ? CONTAINER_INTERFACES : listener.host)],
			["BLUEMAP_PORT", String(listener.port)],
		]);

		const put = Effect.fn("setupServer.put")(function* (relative: string, data: Uint8Array, mode?: number) {
			const changed = yield* writeIfChanged(fs, join(serverDir, relative), data, mode);

			if (changed) wrote.push(relative);
		});

		const maxPlayers = values.get("MC_MAX_PLAYERS") ?? DEFAULT_MAX_PLAYERS;

		if (!/^[1-9]\d{0,2}$/.test(maxPlayers)) return yield* fail(TOOL, "MC_MAX_PLAYERS must be a whole number from 1 to 999");

		const template = yield* fs.readFileString(join(source, "server.properties.template"));
		const paperPort = values.get("MC_REPLAY_PORT") ?? values.get("MC_SERVER_PORT");

		const filled = new Map([
			...values,
			["MC_MAX_PLAYERS", maxPlayers],
			...(container ? [["MC_SERVER_HOST", CONTAINER_INTERFACES] as const] : []),
			...(paperPort === undefined ? [] : [["MC_PAPER_PORT", paperPort] as const]),
		]);

		const escaped = (name: string): string | undefined => Option.getOrUndefined(Option.map(Option.fromNullishOr(filled.get(name)), propertiesEscape));
		const rendered = yield* substitute(template, escaped);

		const existing = join(serverDir, "server.properties");
		const current = (yield* fs.exists(existing)) ? properties(yield* fs.readFileString(existing)) : undefined;
		const wanted = properties(rendered);

		if (current === undefined || [...wanted].some(([key, value]) => current.get(key) !== value)) yield* put("server.properties", Buffer.from(rendered), SECRET_MODE);

		const whitelist = join(serverDir, "whitelist.json");
		const entries = (yield* fs.exists(whitelist)) ? yield* fs.readFileString(whitelist).pipe(Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Schema.Array(WhitelistEntry))))) : [];

		const listed = (yield* fs.readFileString(join(source, "whitelist.txt")))
			.split(LINE_BREAK)
			.map((line) => line.trim())
			.filter((line) => line !== "");

		const player = values.get("MC_PLAYER");

		yield* put("whitelist.json", Buffer.from(JSON.stringify(withPlayers(entries, player === undefined ? listed : [...listed, player]), null, 2)));

		for (const [from, relative] of yield* trackedCopies(fs, source)) {
			const text = yield* fs.readFile(join(source, from));

			if (relative.endsWith(".template")) {
				const filled = yield* substitute(Buffer.from(text).toString(), (name) => bluemap.get(name));

				yield* put(relative.slice(0, -".template".length), Buffer.from(filled));
			} else if (yield* missingMapWorld(fs, serverDir, relative, Buffer.from(text).toString())) {
				if (yield* fs.exists(join(serverDir, relative))) {
					yield* fs.remove(join(serverDir, relative));
					wrote.push(relative);
				}
			} else {
				yield* put(relative, text);
			}
		}

		return wrote;
	});

if (import.meta.main) {
	const command = Command.make("setup-server", { serverDir: Argument.String("server-dir").pipe(Argument.optional) }, ({ serverDir }) =>
		Effect.gen(function* () {
			const sets = yield* Sets;
			const source = join(CHECKOUT, "server");
			const target = resolve(Option.getOrElse(serverDir, () => source));
			const wrote = yield* setupServer(source, target, yield* Effect.flatMap(sets.selectedName, sets.settings));

			yield* Console.log(`setup: ${target}: ${wrote.length === 0 ? "up to date" : wrote.join(", ")}`);
		}),
	);

	runTool(Command.run(command, { version: "0.0.0" }).pipe(Effect.provide(Sets.layer(CHECKOUT, process.env))));
}
