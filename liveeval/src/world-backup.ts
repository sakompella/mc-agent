import { Rcon, type RconUnavailable } from "@lamo/tools/rcon";
import { SERVER_FILES, serverRunDir } from "@lamo/tools/server-use";
import { Effect, FileSystem, Option, type PlatformError, Schema, type Types } from "effect";
import { DEFAULT_SET, type GameSet, Sets } from "@lamo/tools/site";
import { general } from "@lamo/core/python-numbers";
import { arenaLock, readyServer } from "./arena-lock.ts";
import { UNFREEZE } from "./pause.ts";
import { PlayerOffline, UnexpectedReply } from "./replies.ts";
import { ARENA_BOX, PARK_CELL, type Pose } from "./scene.ts";

/** x0 y0 z0 x1 y1 z1, ends included. */
export type Box = readonly [number, number, number, number, number, number];

/** Where the player is left after a run. */
export const SPAWN_POSE = "900.5 77 101.5 0 5";

/** Where the player waits while a scene is built, so nothing is built on it. */
export const PARK_POSE = `${PARK_CELL[0] + 0.5} 77 ${PARK_CELL[1] + 0.5} 0 5`;

export const OVERWORLD = "minecraft:overworld";

/** The world a task starts in, and is left in. */
export const WORLD_SETTINGS = ["time set noon", "weather clear", "difficulty peaceful"];

/** Blocks one clone or fill takes in vanilla. */
export const CLONE_LIMIT = 32768;

/** Far enough east that the copy shades nothing near the arena, and up in open sky, so it overwrites no terrain. */
const BACKUP_DX = 2000;

const BACKUP_Y = 200;

/** Nothing moves it: no fluid flows into it, no gravity, no decay. */
const SHELL_BLOCK = "minecraft:bedrock";

/** Vanilla's reply to a fill whose blocks already match; for a shell face that is the wanted state. */
const NO_BLOCK_CHANGED = "No blocks were filled";

/** Blocks under the arena floor, over the box top and round it that an early-game run backs up: the player can dig, build and walk out. */
const DEPTH_BELOW_FLOOR = 24;

const HEIGHT_ABOVE_BOX = 8;

const MARGIN = 8;

/** What an early-game run backs up and restores. ARENA_BOX itself stays as it is, because every scene digest depends on it. */
export const restoredRegion = ([x0, y0, z0, x1, y1, z1]: Box = ARENA_BOX): Box => [x0 - MARGIN, y0 - DEPTH_BELOW_FLOOR, z0 - MARGIN, x1 + MARGIN, y1 + HEIGHT_ABOVE_BOX, z1 + MARGIN];

export const REGION = restoredRegion();

export class RunFailed extends Schema.TaggedError<RunFailed>()("RunFailed", { reason: Schema.String }) {
	override get message(): string {
		return this.reason;
	}
}

/** The backup box: the same size as `box`, BACKUP_DX blocks east and up at BACKUP_Y. */
export const backupCorner = ([x0, y0, z0, x1, y1, z1]: Box): Box => [x0 + BACKUP_DX, BACKUP_Y, z0, x1 + BACKUP_DX, BACKUP_Y + y1 - y0, z1];

/** `box` cut into runs of whole layers, none over `limit` blocks, which is all one clone or fill takes. */
export const slabs = ([x0, y0, z0, x1, y1, z1]: Box, limit: number = CLONE_LIMIT): Box[] => {
	const layer = (x1 - x0 + 1) * (z1 - z0 + 1);

	if (layer > limit) throw new RangeError(`a layer of ${layer} blocks is over the ${limit} one clone takes`);
	const rows = Math.floor(limit / layer);

	return Array.from({ length: Math.ceil((y1 - y0 + 1) / rows) }, (_, index): Box => {
		const y = y0 + index * rows;

		return [x0, y, z0, x1, Math.min(y + rows - 1, y1), z1];
	});
};

/** Where the part `slab` of `region` is kept: the shift that takes `region` to `backupCorner(region)`. */
export const inBackup = ([x0, y0, z0, x1, y1, z1]: Box, region: Box): Box => [x0 + BACKUP_DX, y0 + BACKUP_Y - region[1], z0, x1 + BACKUP_DX, y1 + BACKUP_Y - region[1], z1];

/** Whether the block that holds the point is in `box`. */
export const contains = ([x0, y0, z0, x1, y1, z1]: Box, [x, y, z]: readonly [number, number, number]): boolean =>
	x0 <= Math.floor(x) && Math.floor(x) <= x1 && y0 <= Math.floor(y) && Math.floor(y) <= y1 && z0 <= Math.floor(z) && Math.floor(z) <= z1;

/** The six faces of a one-block shell round `box`: edges and corners are left out, because nothing flows or falls through them. */
export const shellFaces = ([x0, y0, z0, x1, y1, z1]: Box): Box[] => [
	[x0, y0 - 1, z0, x1, y0 - 1, z1],
	[x0, y1 + 1, z0, x1, y1 + 1, z1],
	[x0 - 1, y0, z0, x0 - 1, y1, z1],
	[x1 + 1, y0, z0, x1 + 1, y1, z1],
	[x0, y0, z0 - 1, x1, y1, z0 - 1],
	[x0, y0, z1 + 1, x1, y1, z1 + 1],
];

const send = (command: string): Effect.Effect<string, RconUnavailable, Rcon> => Rcon.use((rcon) => rcon.command(command));

/** Fails with UnexpectedReply unless the reply holds one of the `accepted` texts. */
const succeeded = (command: string, ...accepted: ReadonlyArray<string>): Effect.Effect<void, RconUnavailable | UnexpectedReply, Rcon> =>
	Effect.flatMap(send(command), (reply) => (accepted.some((text) => reply.includes(text)) ? Effect.void : Effect.fail(new UnexpectedReply({ what: `that \`${command}\` worked`, reply }))));

const clone = (source: Box, target: Box) => succeeded(`clone ${source.join(" ")} ${target.slice(0, 3).join(" ")}`, "Successfully cloned");

/** x0 z0 x1 z1 of what is forceloaded round the backup: the backup box, and its shell when there is one. */
const backupChunks = (region: Box, shell: boolean): readonly [number, number, number, number] => {
	const [bx0, , bz0, bx1, , bz1] = backupCorner(region);
	const pad = shell ? 1 : 0;

	return [bx0 - pad, bz0 - pad, bx1 + pad, bz1 + pad];
};

/** Whether the backup of `region` still has its bedrock shell, which goes when the backup is cleared: one block of each face. */
const walledIn = (region: Box) =>
	Effect.map(
		Effect.forEach(shellFaces(backupCorner(region)), ([x, y, z]) => send(`execute if block ${x} ${y} ${z} ${SHELL_BLOCK}`)),
		(replies) => replies.every((reply) => reply.includes("Test passed")),
	);

/** The file holds either its old text or the new, never half. */
export const writeAtomic = (path: string, text: string): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const temporary = `${path}.tmp`;

		yield* fs.makeDirectory(path.slice(0, path.lastIndexOf("/")), { recursive: true });
		yield* fs.writeFileString(temporary, text);
		yield* fs.rename(temporary, path);
	});

/** The world-change record: the region saved, and marks a restore acts on. The same file Python writes, so either restores the other's run. */
const Changes = Schema.Struct({
	box: Schema.optionalKey(Schema.Tuple([Schema.Int, Schema.Int, Schema.Int, Schema.Int, Schema.Int, Schema.Int])),
	backup_dx: Schema.optionalKey(Schema.Int),
	shell: Schema.optionalKey(Schema.Boolean),
	saving: Schema.optionalKey(Schema.Boolean),
});

const decodeChanges = Schema.decodeUnknownEffect(Schema.fromJsonString(Changes));

const readJsonRecord = <A>(path: string, decode: (text: string) => Effect.Effect<A, Schema.SchemaError>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		if (!(yield* fs.exists(path))) return Option.none<A>();

		return Option.some(yield* fs.readFileString(path).pipe(Effect.flatMap(decode)));
	}).pipe(Effect.catchTag("SchemaError", (error) => Effect.fail(new RunFailed({ reason: `${path} is not a record this evaluator reads: ${error.message}` }))));

/**
 * Where a set's runs keep their recovery records. The arena, its backup box and the task world are the server's, so their records are too: they lie beside its arena lock, and a run on
 * any set of the server finds what the last one left. The spawnpoint and inventory records are of the set's own player.
 */
export interface Places {
	readonly arenaLock: string;
	/** What an early-game run changed of the arena, and where its backup is. */
	readonly changes: string;
	/** The task world a bench or free play run left up. */
	readonly benchWorld: string;
	/** Where each of the server's sets kept `changes` and `benchWorld` of its own before they were the server's (`takeArena`). */
	readonly oldChanges: ReadonlyArray<string>;
	readonly oldBenchWorlds: ReadonlyArray<string>;
	readonly inventoryRecord: string;
	/** The inventory record of each of the server's sets: while one exists, the arena holds that player's items. */
	readonly inventoryRecords: ReadonlyArray<{ readonly set: string; readonly path: string }>;
	readonly respawnRecord: (player: string, mainPlayer: string) => string;
}

/** The default set keeps the places from before sets; another set has its own. `onServer` names the sets on the server (`serverPlaces`). */
export const placesOf = (root: string, set: Pick<GameSet, "name" | "serverHost" | "serverPort">, onServer: ReadonlyArray<string> = [set.name]): Places => {
	const serverDir = serverRunDir(root, set);
	const logDirOf = (name: string): string => (name === DEFAULT_SET ? `${root}/logs/agent` : `${root}/logs/agent/sets/${name}`);
	const inventoryRecordOf = (name: string): string => (name === DEFAULT_SET ? `${root}/run/inventory-check.json` : `${root}/run/sets/${name}/inventory-check.json`);
	const logDir = logDirOf(set.name);

	return {
		arenaLock: `${serverDir}/${SERVER_FILES.arenaLock}`,
		changes: `${serverDir}/live_world_changes.json`,
		benchWorld: `${serverDir}/bench_world.json`,
		oldChanges: onServer.map((name) => `${logDirOf(name)}/live_world_changes.json`),
		oldBenchWorlds: onServer.map((name) => `${logDirOf(name)}/bench_world.json`),
		inventoryRecord: inventoryRecordOf(set.name),
		inventoryRecords: [...new Set([set.name, ...onServer])].map((name) => ({ set: name, path: inventoryRecordOf(name) })),
		respawnRecord: (player, mainPlayer) => (player === mainPlayer ? `${logDir}/live_respawn.json` : `${logDir}/live_respawn_${player}.json`),
	};
};

/**
 * The places of `set`, with every set of the checkout `root` that plays on its server, as their files say: this process's environment overrides every set's server at once. An old
 * record does not name its server, so `set`'s own counts only when its file names this one.
 */
export const serverPlaces = (root: string, set: GameSet) =>
	Effect.gen(function* () {
		const sets = yield* Sets;
		const onServer = yield* Effect.filter(yield* sets.names, (name) => Effect.map(sets.server(name), ({ host, port }) => host === set.serverHost && port === set.serverPort));

		return placesOf(root, set, onServer);
	}).pipe(Effect.provide(Sets.layer(root, {})));

/**
 * Moves the newest of the records at `record` and `old` to `record`, and drops the others. The sets of a server share one backup box and one task world, so the newest record says what
 * is there now; an older one's backup is gone, and restoring it too would copy what the first restore cleared over the arena.
 */
const adoptRecord = (record: string, old: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const present = yield* Effect.filter([record, ...old], (path) => fs.exists(path));
		const dated = yield* Effect.forEach(present, (path) => Effect.map(fs.stat(path), ({ mtime }) => ({ path, at: Option.getOrElse(mtime, () => new Date(0)).getTime() })));
		const newest = dated.toSorted((left, right) => right.at - left.at)[0];

		if (newest !== undefined && newest.path !== record) yield* writeAtomic(record, yield* fs.readFileString(newest.path));
		yield* Effect.forEach(
			present.filter((path) => path !== record),
			(path) => fs.remove(path),
			{ discard: true },
		);
	});

/** Takes the server's arena for the scope, so runs on one server queue, and then the records its sets kept of their own before the records were the server's: no run that wrote one still plays. */
export const takeArena = (places: Places) =>
	Effect.gen(function* () {
		yield* arenaLock(places.arenaLock);
		yield* adoptRecord(places.changes, places.oldChanges);
		yield* adoptRecord(places.benchWorld, places.oldBenchWorlds);
	});

/** Takes the arena of the server `set` plays on (`takeArena`) and has the server up for the scope (`readyServer`). */
export const readyArena = ({ root, set, places }: { readonly root: string; readonly set: GameSet; readonly places: Places }) =>
	Effect.andThen(takeArena(places), readyServer(root, set, places.arenaLock));

/**
 * Puts the saved region back and clears the backup, if a backup is recorded: a clone that fails stops before the record is dropped, so the
 * next restore tries again. A record marked `saving` has no whole backup, because the save never finished or a restore that put the region back
 * died while it cleared the backup, so the region is not cloned back; what is left of the backup is taken down all the same.
 */
export const restoreBox = (places: Places) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const found = yield* readJsonRecord(places.changes, decodeChanges);

		if (Option.isNone(found)) return;
		const record = found.value;
		const region = record.box;

		if (region === undefined) {
			return yield* new RunFailed({ reason: `${places.changes} names no region, so it is from a build older than regions: check the arena, then delete the file` });
		}

		const shell = record.shell === true;
		const [x0, y0, z0, x1, y1, z1] = region;
		const [bx0, bz0, bx1, bz1] = backupChunks(region, shell);

		const unload = Effect.andThen(send(`forceload remove ${bx0} ${bz0} ${bx1} ${bz1}`), send(`forceload remove ${x0} ${z0} ${x1} ${z1}`));

		if (record.saving !== true && shell) {
			// A server that restarted since the save holds neither loaded, and it clones only loaded chunks.
			yield* send(`forceload add ${x0} ${z0} ${x1} ${z1}`);
			yield* send(`forceload add ${bx0} ${bz0} ${bx1} ${bz1}`);

			if (!(yield* walledIn(region))) {
				yield* unload;

				return yield* new RunFailed({ reason: `the arena ${places.changes} names has no backup any more: another run put it back or the world is another one. Check the arena, then delete the file` });
			}
		}

		if (record.saving !== true) {
			yield* send(`kill @e[type=minecraft:item,x=${x0},y=${y0},z=${z0},dx=${x1 - x0 + 1},dy=${y1 - y0 + 1},dz=${z1 - z0 + 1}]`);
			yield* Effect.forEach(slabs(region), (slab) => clone(inBackup(slab, region), slab), { discard: true });
			// From the first fill below on, the backup is no copy of the region.
			yield* writeAtomic(places.changes, JSON.stringify({ ...record, saving: true }));
		}

		yield* Effect.forEach(slabs(region).toReversed(), (slab) => send(`fill ${inBackup(slab, region).join(" ")} air`), { discard: true });

		if (shell) yield* Effect.forEach(shellFaces(backupCorner(region)), (face) => send(`fill ${face.join(" ")} air`), { discard: true });
		yield* unload;
		yield* fs.remove(places.changes, { force: true });
	});

/**
 * Copies `region` to the far backup box, then records that, so a restore is exact. The record goes down first, marked `saving`, so a save
 * that dies anywhere can be cleaned up. A record already there is an earlier run that died with its scene up: its backup is the real arena,
 * so it goes back first. With `shell`, bedrock walls the backup in on all six faces before the clone, so nothing falls or flows out of it.
 */
export const saveWorld = (places: Places, mainPlayer: string, region: Box, shell: boolean, inventoryCheck = false) =>
	Effect.gen(function* () {
		yield* restoreWorld(places, mainPlayer, inventoryCheck);
		const record: Types.Mutable<typeof Changes.Type> = { box: region, backup_dx: BACKUP_DX };

		if (shell) record.shell = true;

		yield* writeAtomic(places.changes, JSON.stringify({ ...record, saving: true }));
		const [x0, , z0, x1, , z1] = region;

		yield* send(`forceload add ${x0} ${z0} ${x1} ${z1}`);
		yield* send(`forceload add ${backupChunks(region, shell).join(" ")}`);

		if (shell) yield* Effect.forEach(shellFaces(backupCorner(region)), (face) => succeeded(`fill ${face.join(" ")} ${SHELL_BLOCK}`, "Successfully filled", NO_BLOCK_CHANGED), { discard: true });
		yield* Effect.forEach(slabs(region), (slab) => clone(slab, inBackup(slab, region)), { discard: true });
		yield* writeAtomic(places.changes, JSON.stringify(record));
	});

/**
 * Unfreezes the server and has it save, which a killed run of any kind may have left it not doing, then puts the region back and then the recorded spawnpoint, the second even when
 * the first fails.
 * Refused while an inventory check of a set on the server needs recovery, unless `inventoryCheck`: that is the check itself.
 */
export const restoreWorld = (places: Places, mainPlayer: string, inventoryCheck = false) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		const [pending] = inventoryCheck ? [] : yield* Effect.filter(places.inventoryRecords, ({ path }) => fs.exists(path));

		if (pending !== undefined) return yield* new RunFailed({ reason: `inventory check needs recovery; run LAMO_SET=${pending.set} bun tools/src/inventory-check.ts --restore first` });
		yield* send(UNFREEZE);
		yield* send("save-on");
		const box = yield* Effect.exit(restoreBox(places));
		const respawn = yield* Effect.exit(restoreRespawn(places, mainPlayer, mainPlayer, false));

		yield* box;
		yield* respawn;
	});

/** Where a player comes back after a death. Java has no command to clear a spawnpoint, so "none" is the world spawn. The record names its player. */
const Respawn = Schema.Struct({ x: Schema.Int, y: Schema.Int, z: Schema.Int, yaw: Schema.Number, pitch: Schema.Number, dimension: Schema.String, player: Schema.String });

export type Respawn = typeof Respawn.Type;

const decodeRespawn = Schema.decodeUnknownEffect(Schema.fromJsonString(Respawn));

export const respawnCommand = (respawn: Respawn): string => {
	const command = `spawnpoint ${respawn.player} ${respawn.x} ${respawn.y} ${respawn.z} ${general(respawn.yaw)} ${general(respawn.pitch)}`;

	return respawn.dimension === OVERWORLD ? command : `execute in ${respawn.dimension} run ${command}`;
};

export const respawnAt = (pose: Pick<Pose, "x" | "z"> & { readonly y: number } & { readonly yaw: number; readonly pitch: number }, player: string, dimension: string = OVERWORLD): Respawn => ({
	x: Math.floor(pose.x),
	y: Math.floor(pose.y),
	z: Math.floor(pose.z),
	yaw: pose.yaw,
	pitch: pose.pitch,
	dimension,
	player,
});

const WORLD_SPAWN = SPAWN_POSE.split(" ").map(Number);

const worldSpawn = (player: string): Respawn => respawnAt({ x: WORLD_SPAWN[0] ?? 0, y: WORLD_SPAWN[1] ?? 0, z: WORLD_SPAWN[2] ?? 0, yaw: WORLD_SPAWN[3] ?? 0, pitch: WORLD_SPAWN[4] ?? 0 }, player);

const DATA = "has the following entity data: ";

const FIELDS = {
	pos: /^\[I; (-?\d+), (-?\d+), (-?\d+)\]$/,
	yaw: /^(-?[\d.]+(?:[eE][-+]?\d+)?)f$/,
	pitch: /^(-?[\d.]+(?:[eE][-+]?\d+)?)f$/,
	dimension: /^"([^"]+)"$/,
} as const;

/** One field of the player's `respawn` data, none when the server finds nothing there. */
const respawnField = (player: string, field: keyof typeof FIELDS) =>
	Effect.flatMap(send(`data get entity ${player} respawn.${field}`), (reply): Effect.Effect<Option.Option<RegExpExecArray>, PlayerOffline | UnexpectedReply> => {
		if (reply.includes("No entity was found")) return Effect.fail(new PlayerOffline({ player, reply }));

		if (reply.includes("Found no elements matching")) return Effect.succeed(Option.none<RegExpExecArray>());
		const at = reply.trim().indexOf(DATA);
		const found = at < 0 ? null : FIELDS[field].exec(reply.trim().slice(at + DATA.length));

		return found === null ? Effect.fail(new UnexpectedReply({ what: `the spawnpoint ${field} of ${player}`, reply })) : Effect.succeed(Option.some(found));
	});

/** The player's spawnpoint, one query per field, because the server shortens the whole compound with `...`. None when it has none. */
export const readRespawn = (player: string) =>
	Effect.gen(function* () {
		const pos = yield* respawnField(player, "pos");

		if (Option.isNone(pos)) return Option.none<Respawn>();
		const yaw = yield* respawnField(player, "yaw");
		const pitch = yield* respawnField(player, "pitch");
		const dimension = yield* respawnField(player, "dimension");

		if (Option.isNone(yaw) || Option.isNone(pitch) || Option.isNone(dimension)) {
			return yield* new UnexpectedReply({ what: `the spawnpoint yaw, pitch and dimension of ${player}`, reply: "a position but not the rest" });
		}

		return Option.some({
			x: Number(pos.value[1]),
			y: Number(pos.value[2]),
			z: Number(pos.value[3]),
			yaw: Number(yaw.value[1]),
			pitch: Number(pitch.value[1]),
			dimension: dimension.value[1] ?? OVERWORLD,
			player,
		});
	});

/** Sets the spawnpoint. False when the player is offline. */
const sendRespawn = (respawn: Respawn) =>
	Effect.flatMap(send(respawnCommand(respawn)), (reply) => {
		if (reply.includes("Set spawn point to")) return Effect.succeed(true);

		if (reply.includes("No player was found")) return Effect.succeed(false);

		return Effect.fail(new UnexpectedReply({ what: `that \`${respawnCommand(respawn)}\` was taken`, reply }));
	});

/** The player respawns at `pose` until `restoreRespawn`. The spawnpoint it had is recorded first, unless an earlier run that died left its record. */
export const setRespawn = (places: Places, mainPlayer: string, pose: Pose, player: string, dimension: string = OVERWORLD) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const record = places.respawnRecord(player, mainPlayer);

		if (!(yield* fs.exists(record))) yield* writeAtomic(record, JSON.stringify(Option.getOrElse(yield* readRespawn(player), () => worldSpawn(player))));

		if (!(yield* sendRespawn(respawnAt(pose, player, dimension)))) return yield* new PlayerOffline({ player, reply: "left before its spawnpoint was set" });
	});

/**
 * Puts the player's recorded spawnpoint back and drops the record once the server says it is set. An offline player cannot take it, so the
 * record stays for the next restore, unless `forgetIfOffline`: a throwaway test name keeps the scene's spawnpoint.
 */
export const restoreRespawn = (places: Places, mainPlayer: string, player: string, forgetIfOffline: boolean) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const record = places.respawnRecord(player, mainPlayer);
		const found = yield* readJsonRecord(record, decodeRespawn);

		if (Option.isNone(found)) return;

		if (!(yield* sendRespawn(found.value))) {
			if (!forgetIfOffline) return yield* Effect.logWarning(`${player} is offline; its spawnpoint is still the scene's. The next restore puts it back.`);
			yield* Effect.logWarning(`${player} is offline; it keeps the scene's spawnpoint, and its record is dropped.`);
		}

		yield* fs.remove(record);
	});
