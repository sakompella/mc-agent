import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Predicate, Result, Schema } from "effect";

const isJsonObject = (value: Schema.Json | undefined): value is Schema.JsonObject => Predicate.isObject(value);

/**
 * `over` laid on `base`: objects merge key by key, all the way down, and any other value replaces the base's. `null` drops the base's key.
 * An object whose `kind` differs from the base's (a `play` of another kind) replaces the base's whole, so no key of the other kind is left behind.
 */
export const mergePieces = (base: Schema.JsonObject, over: Schema.JsonObject): Schema.JsonObject =>
	Object.fromEntries(
		[...new Set([...Object.keys(base), ...Object.keys(over)])].flatMap((key): Array<[string, Schema.Json]> => {
			const below = base[key];
			const value = over[key];

			if (value === undefined) return below === undefined ? [] : [[key, below]];

			if (value === null) return [];

			const sameKind = isJsonObject(value) && isJsonObject(below) && (value["kind"] === undefined || value["kind"] === below["kind"]);

			return [[key, sameKind ? mergePieces(below, value) : value]];
		}),
	);

/** The agent settings that name a file or directory relative to the spec file that gives them; `library.repo` is the other. */
export const AGENT_PATHS = ["ai_config_file", "seed_knowledge", "wiki"] as const;

/** `agent` with its paths absolute from `dir`, its file's directory. */
const absoluteAgent = (agent: Schema.JsonObject, dir: string): Schema.JsonObject => {
	const library = agent["library"];

	const paths: Array<[string, Schema.Json]> = AGENT_PATHS.flatMap((key) => {
		const path = agent[key];

		return Predicate.isString(path) ? [[key, resolve(dir, path)]] : [];
	});

	if (isJsonObject(library) && Predicate.isString(library["repo"])) paths.push(["library", { repo: resolve(dir, library["repo"]) }]);

	return mergePieces(agent, Object.fromEntries(paths));
};

/** `piece` with the paths of its agent, and of each team player's agent, absolute, from `dir`, its file's directory, so they name the same files once merged into a spec in another directory. */
const absolutePaths = (piece: Schema.JsonObject, dir: string): Schema.JsonObject => {
	const agentOf = (holder: Schema.JsonObject): Schema.JsonObject => {
		const agent = holder["agent"];

		return isJsonObject(agent) ? mergePieces(holder, { agent: absoluteAgent(agent, dir) }) : holder;
	};

	const team = piece["team"];
	const players = isJsonObject(team) ? team["players"] : undefined;
	const absolute = agentOf(piece);

	return Array.isArray(players) ? mergePieces(absolute, { team: { players: players.map((player) => (isJsonObject(player) ? agentOf(player) : player)) } }) : absolute;
};

const Extends = Schema.Struct({ extends: Schema.optionalKey(Schema.Union([Schema.NonEmptyString, Schema.Array(Schema.NonEmptyString)])) });

/**
 * The spec in `file` with the pieces it `extends` merged in: `extends` is a path or a list of paths to other spec files, relative to the
 * file that names them, each of which may extend others. Pieces merge in order, each over the ones before (`mergePieces`), and the file's own
 * keys over them all. A piece's paths are made absolute from its own directory; the file's own stay as written. The result has no `extends`.
 */
export const readWithPieces = (path: string, chain: ReadonlyArray<string> = []): Result.Result<Schema.JsonObject, string> =>
	Result.gen(function* () {
		const file = resolve(path);

		if (chain.includes(file)) return yield* Result.fail(`${[...chain, file].join(" extends ")}: the spec extends itself in a cycle`);
		const text = yield* Result.try({ try: () => readFileSync(file, "utf8"), catch: (error) => `${file}: ${error instanceof Error ? error.message : String(error)}` });
		const own = yield* Result.mapError(Schema.decodeUnknownResult(Schema.fromJsonString(Schema.JsonObject))(text), (error) => `${file}: ${error.message}`);
		const named = yield* Result.mapError(Schema.decodeUnknownResult(Extends)(own), (error) => `${file}: ${error.message}`);
		const { extends: _extends, ...spec } = own;
		let merged: Schema.JsonObject = {};

		for (const name of [named.extends ?? []].flat()) {
			const piece = resolve(dirname(file), name);
			merged = mergePieces(merged, absolutePaths(yield* readWithPieces(piece, [...chain, file]), dirname(piece)));
		}

		return mergePieces(merged, spec);
	});
