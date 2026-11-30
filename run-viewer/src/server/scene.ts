import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { Option, Predicate, Schema } from "effect";
import { type ServerEvent, serverEvents } from "@lamo/liveeval/telemetry";
import type { BlockChange, BlockModel, Scene, ScenePlayer, Track } from "../wire.ts";
import { type Column, regionReader, type Section, seedOf } from "./anvil.ts";
import { type BlockModels, blockModels, type Baked } from "./block-models.ts";
import { openZip } from "./jar.ts";
import { readText } from "./python.ts";
import { readTrack } from "./tracks.ts";

/**
 * The world round a run's players for the 3D view (`Scene` in wire.ts), read on this host: the players' paths from the server telemetry (a team's, for a player of a team run),
 * the terrain from the world the run started in, and the game's textures from the client jar BlueMap keeps beside the set's server. Privileged: the agent never sees it.
 */

/** Where a set's worlds are on this host: its Paper directory and the kept world templates. */
export interface WorldPlaces {
	readonly server: string;
	readonly templates: string;
}

export class SceneUnavailable extends Schema.TaggedError<SceneUnavailable>()("SceneUnavailable", { reason: Schema.String }) {}

const RunFacts = Schema.Struct({
	trial: Schema.Struct({ set: Schema.String, player: Schema.String }),
	description: Schema.optionalKey(Schema.Struct({ restoration: Schema.Struct({ method: Schema.String, template: Schema.optionalKey(Schema.Struct({ name: Schema.String })) }) })),
	verifier: Schema.optionalKey(Schema.Struct({ bench: Schema.optionalKey(Schema.Struct({ team_run: Schema.optionalKey(Schema.String) })) })),
	recordings: Schema.optionalKey(Schema.Struct({ server: Schema.NullOr(Schema.Struct({ clock_offset_s: Schema.optionalKey(Schema.Number) })) })),
});

const TeamFacts = Schema.Struct({ players: Schema.Array(Schema.Struct({ player: Schema.String, run_id: Schema.String })) });

const decodedFile = <A>(schema: Schema.Codec<A, unknown>, path: string): A | undefined => {
	const text = readText(path);

	return text === undefined ? undefined : Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(schema))(text));
};

/** Samples closer than this, in blocks and seconds, to the one kept before are left out of a path. */
const THIN_BLOCKS = 0.3;

const THIN_MS = 2000;

/** A path with only the samples that moved, or came a while after the last kept, and the last. */
export const thinned = (track: Track): Track => {
	const kept: Array<Track["samples"][number]> = [];

	for (const [index, sample] of track.samples.entries()) {
		const last = kept.at(-1);

		if (last === undefined || index === track.samples.length - 1 || Math.hypot(sample.x - last.x, sample.y - last.y, sample.z - last.z) >= THIN_BLOCKS || sample.at - last.at >= THIN_MS)
			kept.push(sample);
	}

	return { ...track, samples: kept };
};

/** Chunks a side round each place a player stood, beyond its own. */
const CHUNK_REACH = 2;

const MAX_CHUNKS = 1200;

/** Blocks below the lowest place a player stood that are still drawn. */
const BELOW_PLAYERS = 12;

const chunkKey = (cx: number, cz: number): string => `${cx},${cz}`;

/** The chunks within `CHUNK_REACH` of the players' paths, in the order the players first came near them, at most `MAX_CHUNKS`. */
export const chunksNear = (players: ReadonlyArray<ScenePlayer>): ReadonlyArray<readonly [number, number]> => {
	const samples = players.flatMap((player) => player.track.samples).toSorted((a, b) => a.at - b.at);
	const chosen = new Map<string, readonly [number, number]>();

	for (const sample of samples) {
		const [cx, cz] = [Math.floor(sample.x / 16), Math.floor(sample.z / 16)];

		for (let dx = -CHUNK_REACH; dx <= CHUNK_REACH; dx += 1)
			for (let dz = -CHUNK_REACH; dz <= CHUNK_REACH; dz += 1) if (chosen.size < MAX_CHUNKS) chosen.set(chunkKey(cx + dx, cz + dz), [cx + dx, cz + dz]);
	}

	return [...chosen.values()];
};

const numberIn = (event: ServerEvent, key: string): number => (Predicate.isNumber(event[key]) ? event[key] : Number.NaN);

/** Blocks broken and placed, from the telemetry's `block_break` and `block_place` events; a placed block's model is `bakedOf` its block, the event's name lowercased. */
export const changesOf = (events: ReadonlyArray<ServerEvent>, names: ReadonlySet<string>, offsetMs: number, bakedOf: (state: string) => number | null): ReadonlyArray<BlockChange> =>
	events.flatMap((event) =>
		(event.type === "block_break" || event.type === "block_place") && Predicate.isString(event.player) && names.has(event.player)
			? [
					{
						at: Math.round(event.ms - offsetMs),
						player: event.player,
						x: numberIn(event, "x"),
						y: numberIn(event, "y"),
						z: numberIn(event, "z"),
						placed: event.type === "block_place" ? bakedOf(String(event["block"] ?? "").toLowerCase()) : null,
					},
				]
			: [],
	);

const SIDES: ReadonlyArray<readonly [number, number, number]> = [
	[0, -1, 0],
	[0, 1, 0],
	[0, 0, -1],
	[0, 0, 1],
	[-1, 0, 0],
	[1, 0, 0],
];

/** The sides of a block of `model` that its neighbours (`neighbour`, by offset) leave open, a bit for each side of `SIDES`: no block there, or one that neither hides it nor is its own fluid. */
const openSides = (model: Baked, neighbour: (dx: number, dy: number, dz: number) => Baked | undefined): number => {
	let open = 0;

	for (let side = 0; side < 6; side += 1) {
		const [dx = 0, dy = 0, dz = 0] = SIDES[side] ?? [];
		const next = neighbour(dx, dy, dz);

		if (next === undefined || !(next.occludes || (model.fluid !== null && next.fluid === model.fluid))) open |= 1 << side;
	}

	return open;
};

/** For each block drawn: x and z less `origin`, y, its model and the sides its neighbours leave open (`Scene.blocks`), from the columns' blocks at or above `floor`. */
export const visibleBlocks = (
	columns: ReadonlyArray<Column>,
	floor: number,
	origin: readonly [number, number],
	bakedOf: (state: string) => Baked | undefined,
	indexOf: (state: string) => number,
): Int16Array => {
	const columnKey = (cx: number, cz: number): number => (cx + 32_768) * 65_536 + cz + 32_768;
	const byKey = new Map(columns.map((column) => [columnKey(column.cx, column.cz), column]));
	const paletteBaked = new Map<Section, ReadonlyArray<Baked | undefined>>();

	const bakedOfSection = (section: Section): ReadonlyArray<Baked | undefined> => {
		const kept = paletteBaked.get(section) ?? section.palette.map(bakedOf);
		paletteBaked.set(section, kept);

		return kept;
	};

	const bakedAt = (x: number, y: number, z: number): Baked | undefined => {
		const section = byKey.get(columnKey(x >> 4, z >> 4))?.sections.get(y >> 4);

		return section === undefined ? undefined : bakedOfSection(section)[section.indices === null ? 0 : (section.indices[((y & 15) * 16 + (z & 15)) * 16 + (x & 15)] ?? 0)];
	};

	const out: Array<number> = [];

	for (const column of columns)
		for (const [sy, section] of column.sections) {
			if (sy * 16 + 15 < floor) continue;
			const models = bakedOfSection(section);

			if (models.every(Predicate.isUndefined)) continue;

			for (let index = 0; index < 4096; index += 1) {
				const entry = section.indices === null ? 0 : (section.indices[index] ?? 0);
				const model = models[entry];
				const y = sy * 16 + (index >> 8);

				if (model === undefined || y < floor) continue;
				const x = column.cx * 16 + (index & 15);
				const z = column.cz * 16 + ((index >> 4) & 15);
				const open = openSides(model, (dx, dy, dz) => bakedAt(x + dx, y + dy, z + dz));

				if (open === 0 && model.quads.every((quad) => quad.cull !== null)) continue;
				out.push(x - origin[0], y, z - origin[1], indexOf(section.palette[entry] ?? "air"), open);
			}
		}

	return Int16Array.from(out);
};

const modelsByJar = new Map<string, BlockModels & { readonly read: (path: string) => Uint8Array | undefined }>();

/** The client jar BlueMap downloaded beside the set's server, `server/bluemap/minecraft-client-<version>.jar`. */
const jarOf = (server: string): string | undefined => {
	const dir = join(server, "bluemap");
	const names = statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true ? readdirSync(dir) : [];

	return Option.getOrUndefined(
		Option.map(
			Option.fromUndefinedOr(
				names
					.filter((name) => /^minecraft-client-.*\.jar$/.test(name))
					.toSorted()
					.at(-1),
			),
			(name) => join(dir, name),
		),
	);
};

const modelsOf = (jar: string) => {
	const kept = modelsByJar.get(jar);

	if (kept !== undefined) return kept;
	const read = openZip(jar);
	const models = { ...blockModels(read), read };
	modelsByJar.set(jar, models);

	return models;
};

/** The world folders a run's terrain comes from, first found first: the template it started from and, when it has the same seed, the set's task world, which holds what the template did not generate; or the set's main world for an arena run. */
export const worldsOf = (method: string, template: string | undefined, places: WorldPlaces): ReadonlyArray<string> => {
	if (method === "region-clone") return [join(places.server, "world")];

	if (template === undefined) return [];
	const kept = join(places.templates, template, "world");
	const task = join(places.server, "bench_task");
	const seed = seedOf(kept);
	const sameSeed = seed !== undefined && seed === seedOf(task);

	return sameSeed ? [kept, task] : [kept];
};

const SCENES_KEPT = 4;

const scenes = new Map<string, Scene>();

/** Where run `id`'s scene is read from: its record, its server telemetry and who played, the worlds and the client jar; or why it is unavailable. */
const sourceOf = (evalsRoot: string, id: string, placesOf: (set: string) => WorldPlaces | undefined) => {
	const facts = decodedFile(RunFacts, join(evalsRoot, id, "run.json"));

	if (facts === undefined) return new SceneUnavailable({ reason: `run ${id} has no run record` });
	const team = facts.verifier?.bench?.team_run;
	const telemetry = join(evalsRoot, team ?? id, "server.jsonl");
	const roster = team === undefined ? [{ player: facts.trial.player, run_id: id }] : (decodedFile(TeamFacts, join(evalsRoot, team, "team.json"))?.players ?? []);
	const places = placesOf(facts.trial.set);
	const restoration = facts.description?.restoration;
	const stat = statSync(telemetry, { throwIfNoEntry: false, bigint: true });

	if (stat === undefined) return new SceneUnavailable({ reason: `no server telemetry for run ${id}` });

	if (places === undefined) return new SceneUnavailable({ reason: `set ${facts.trial.set}'s server is not on this host` });

	if (restoration === undefined) return new SceneUnavailable({ reason: `run ${id} does not say which world it played in` });
	const worlds = worldsOf(restoration.method, restoration.template?.name, places);
	const jar = jarOf(places.server);

	if (worlds.length === 0 || jar === undefined) return new SceneUnavailable({ reason: worlds.length === 0 ? `no world for run ${id}` : `no client jar in ${places.server}/bluemap` });

	return { facts, telemetry, roster, stat, worlds, jar };
};

/** The scene of run `id`, from its record in `evalsRoot`; a run with no record, no telemetry or no world it can read is unavailable, with the reason. */
export const sceneOf = (evalsRoot: string, id: string, placesOf: (set: string) => WorldPlaces | undefined): Scene | SceneUnavailable => {
	const source = sourceOf(evalsRoot, id, placesOf);

	if (source instanceof SceneUnavailable) return source;
	const { facts, telemetry, roster, stat, worlds, jar } = source;
	const key = JSON.stringify([id, String(stat.mtimeNs), worlds]);
	const kept = scenes.get(key);

	if (kept !== undefined) return kept;
	const offsetMs = (facts.recordings?.server?.clock_offset_s ?? 0) * 1000;
	const events = serverEvents(readText(telemetry) ?? "");

	if (!events.some((event) => event.type === "run_start")) return new SceneUnavailable({ reason: `${telemetry} has no run_start` });
	const players = roster.map(({ player, run_id }) => ({ name: player, run: run_id, track: thinned(readTrack(events, player, offsetMs / 1000)) }));
	const baking = modelsOf(jar);
	const states: Array<string> = [];
	const stateIndex = new Map<string, number>();

	const indexOf = (state: string): number => {
		if (!stateIndex.has(state)) {
			stateIndex.set(state, states.length);
			states.push(state);
		}

		return stateIndex.get(state) ?? 0;
	};

	const readers = worlds.map(regionReader);
	const wanted = chunksNear(players);
	const columns = wanted.flatMap(([cx, cz]) => Option.toArray(Option.firstSomeOf(readers.map((read) => Option.fromUndefinedOr(read(cx, cz))))));
	const lowest = Math.min(...players.flatMap((player) => player.track.samples.map((sample) => sample.y)));
	const floor = Number.isFinite(lowest) ? Math.floor(lowest) - BELOW_PLAYERS : 0;
	const first = players.flatMap((player) => player.track.samples).at(0);
	const origin: readonly [number, number] = first === undefined ? [0, 0] : [Math.floor(first.x), Math.floor(first.z)];
	const blocks = visibleBlocks(columns, floor, origin, baking.bakedOf, indexOf);
	const changes = changesOf(events, new Set(roster.map(({ player }) => player)), offsetMs, (state) => (baking.bakedOf(state) === undefined ? null : indexOf(state)));

	const models: ReadonlyArray<BlockModel> = states.map((state) => {
		const model = baking.bakedOf(state);

		return { state, quads: model?.quads ?? [], tint: model?.tint ?? 0, translucent: model?.translucent ?? false };
	});

	const scene: Scene = {
		run: id,
		players,
		changes,
		source: worlds,
		chunks: columns.length,
		missing: wanted.length - columns.length,
		origin: [origin[0], origin[1]],
		models,
		textures: baking.textures().map((name) => ({ name, png: Buffer.from(baking.read(`assets/minecraft/textures/${name}.png`) ?? new Uint8Array()).toString("base64") })),
		blocks: Buffer.from(blocks.buffer, blocks.byteOffset, blocks.byteLength).toString("base64"),
	};

	if (scenes.size >= SCENES_KEPT) scenes.delete(scenes.keys().next().value ?? "");
	scenes.set(key, scene);

	return scene;
};
