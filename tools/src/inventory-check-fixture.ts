import { resolve } from "node:path";
import { ARENA_BOX } from "@lamo/liveeval/scene";
import { type Places, restoreWorld, saveWorld } from "@lamo/liveeval/world-backup";
import { Clock, Effect, FileSystem, Schema, type Types } from "effect";
import { type Driver, failed, WAIT_MS, writeJson } from "./inventory-check-driver.ts";
import { Rcon } from "./rcon.ts";

const CHEST = "900 77 104";

export const BARRELS = ["894 77 100", "894 77 101"] as const;

/** Every slot of the player, in the order the two barrels hold them: 27 to the first, the rest to the second. */
export const PLAYER_SLOTS = [
	...Array.from({ length: 9 }, (_, index) => `hotbar.${index}`),
	...Array.from({ length: 27 }, (_, index) => `inventory.${index}`),
	"armor.feet",
	"armor.legs",
	"armor.chest",
	"armor.head",
	"weapon.offhand",
] as const;

const GAME_MODES = ["survival", "creative", "adventure", "spectator"] as const;

const DATA = "has the following entity data: ";

const NUMBER = /(-?[\d.]+(?:[eE][-+]?\d+)?)/g;

const DIMENSION = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/;

/** The decimal a float prints as in Python's `format(Decimal(str(x)), "f")`: the shortest digits that read back as `x`, no exponent, a whole number with `.0`. */
export const plain = (value: number): string => {
	if (Object.is(value, -0)) return "-0.0";
	const text = String(value);
	const [mantissa = "", exponent] = text.split("e");

	if (exponent === undefined) return Number.isInteger(value) ? `${text}.0` : text;
	const shift = Number(exponent);
	const sign = mantissa.startsWith("-") ? "-" : "";
	const [whole = "", fraction = ""] = mantissa.replace("-", "").split(".");
	const digits = `${whole}${fraction}`;
	const point = whole.length + shift;

	if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;

	return point >= digits.length ? `${sign}${digits}${"0".repeat(point - digits.length)}` : `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
};

/** The recovery record: where the player was and what it held before the check cleared it. Either implementation restores the other's. */
const Fixture = Schema.Struct({
	out: Schema.optionalKey(Schema.String),
	pose: Schema.Tuple([Schema.Number, Schema.Number, Schema.Number, Schema.Number, Schema.Number]),
	dimension: Schema.String,
	mode: Schema.Int,
	selected: Schema.Int,
	inventory_ready: Schema.Boolean,
	occupied: Schema.Array(Schema.Int),
	world_ready: Schema.Boolean,
});

type Fixture = typeof Fixture.Type;

const decodeDimension = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.String));

const decodeFixture = Schema.decodeUnknownEffect(Schema.fromJsonString(Fixture));

/** What the check works on: where it writes, the set's recovery records and player, and how it sees and drives the client. */
export interface Site {
	readonly out: string;
	readonly places: Places;
	readonly player: string;
}

const send = (command: string) => Rcon.use((rcon) => rcon.command(command));

/** Fails unless the reply holds one of `markers`. */
const ensure = (command: string, ...markers: ReadonlyArray<string>) =>
	Effect.flatMap(send(command), (reply) => (markers.some((marker) => reply.includes(marker)) ? Effect.succeed(reply) : Effect.fail(failed(`fixture command failed: ${command}: ${reply}`))));

export const entityValue = (player: string, path: string) =>
	Effect.gen(function* () {
		const reply = yield* send(`data get entity ${player} ${path}`);
		const at = reply.indexOf(DATA);

		if (at < 0) return yield* failed(`cannot save player ${path}: ${reply}`);

		return reply.slice(at + DATA.length).trim();
	});

export const requireCleanFixture = (site: Site) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const records = [site.places.inventoryRecord, site.places.changes, site.places.respawnRecord(site.player, site.player)];

		if ((yield* Effect.forEach(records, (path) => fs.exists(path))).some(Boolean)) return yield* failed("unrestored fixture exists; restore it before starting another check");
	});

/** Sets the mode and reads it back, so a command that did nothing is accepted only when the mode was already right. */
export const setGameMode = (player: string, mode: number) =>
	Effect.gen(function* () {
		yield* send(`gamemode ${GAME_MODES[mode]} ${player}`);
		const actual = Number(yield* entityValue(player, "playerGameType"));

		if (actual !== mode) return yield* failed(`game mode is ${actual}, expected ${mode}`);
	});

const barrelOf = (index: number) => ({ barrel: BARRELS[Math.floor(index / 27)] ?? "", container: index % 27 });

/** Records the player, saves the arena, copies every occupied slot into the barrels, and sets the fixture up: stone floor, a chest, a log and eight cobblestone. */
export const saveFixture = (site: Site) =>
	Effect.gen(function* () {
		const player = site.player;

		yield* requireCleanFixture(site);
		const position = yield* entityValue(player, "Pos");
		const rotation = yield* entityValue(player, "Rotation");
		const dimension = yield* decodeDimension(yield* entityValue(player, "Dimension")).pipe(Effect.mapError(() => failed("invalid saved dimension")));

		if (!DIMENSION.test(dimension)) return yield* failed("invalid saved dimension");
		const [x, y, z, yaw, pitch, ...extra] = [position, rotation].flatMap((value) => [...value.matchAll(NUMBER)].map((found) => Number(found[1])));

		if (x === undefined || y === undefined || z === undefined || yaw === undefined || pitch === undefined || extra.length > 0) return yield* failed("cannot parse saved player pose");
		const mode = Number(yield* entityValue(player, "playerGameType"));
		const selected = Number(yield* entityValue(player, "SelectedItemSlot"));

		if (![0, 1, 2, 3].includes(mode) || !Number.isInteger(selected) || selected < 0 || selected > 8) return yield* failed("cannot parse saved game mode or selected hotbar slot");
		const occupied: Array<number> = [];

		const record: Types.Mutable<Fixture> = {
			out: resolve(site.out),
			pose: [x, y, z, yaw, pitch] as const,
			dimension,
			mode,
			selected,
			inventory_ready: false,
			occupied,
			world_ready: false,
		};

		yield* writeJson(site.places.inventoryRecord, record);
		yield* saveWorld(site.places, player, ARENA_BOX, false, true);
		record.world_ready = true;
		yield* writeJson(site.places.inventoryRecord, record);

		for (const barrel of BARRELS) {
			yield* ensure(`fill ${barrel} ${barrel} minecraft:air`, "Successfully filled", "No blocks were filled");
			yield* ensure(`setblock ${barrel} minecraft:barrel`, "Changed the block");
		}

		for (const [index, slot] of PLAYER_SLOTS.entries()) {
			const reply = yield* send(`execute if items entity ${player} ${slot} *`);

			if (reply.includes("Test failed")) continue;

			if (!reply.includes("Test passed")) return yield* failed(`cannot inspect inventory slot ${slot}: ${reply}`);
			const { barrel, container } = barrelOf(index);

			yield* ensure(`item replace block ${barrel} container.${container} from entity ${player} ${slot}`, "Replaced");
			occupied.push(index);
		}

		record.inventory_ready = true;
		yield* writeJson(site.places.inventoryRecord, record);
		yield* writeJson(`${site.out}/saved-player.json`, record);
		yield* send(`clear ${player}`);
		yield* setGameMode(player, 0);
		yield* ensure("fill 897 76 99 903 76 106 minecraft:stone", "Successfully filled", "No blocks were filled");
		yield* ensure("fill 897 77 99 903 80 106 minecraft:air", "Successfully filled", "No blocks were filled");
		yield* ensure(`setblock ${CHEST} minecraft:chest[facing=north]`, "Changed the block");
		yield* ensure(`item replace entity ${player} hotbar.0 with minecraft:oak_log 1`, "Replaced");
		yield* ensure(`item replace entity ${player} hotbar.1 with minecraft:cobblestone 8`, "Replaced");
		yield* ensure(`execute in minecraft:overworld run tp ${player} 900.5 77 101.5 0 20.5`, "Teleported");
	});

/**
 * Puts the player and the arena back from the record, and drops the record last. Every step can be repeated: the inventory is marked copied only
 * after the last slot, so a restore that stopped halfway copies all of them again from the barrels, which the arena restore has not yet removed.
 */
export const restoreFixture = (site: Site, driven: Pick<Driver, "input" | "waitScreen">) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const player = site.player;
		const path = site.places.inventoryRecord;

		if (!(yield* fs.exists(path))) return;
		const record = { ...(yield* fs.readFileString(path).pipe(Effect.flatMap(decodeFixture))) };

		yield* driven.input({ release_all: true, tap: ["close_screen"] });
		yield* driven.waitScreen("world", "cleanup-world");

		if (record.inventory_ready) {
			yield* send(`clear ${player}`);

			for (const index of record.occupied) {
				const { barrel, container } = barrelOf(index);

				yield* ensure(`item replace entity ${player} ${PLAYER_SLOTS[index]} from block ${barrel} container.${container}`, "Replaced");
			}

			record.inventory_ready = false;
			yield* writeJson(path, record);
		}

		yield* setGameMode(player, 0);
		yield* driven.input({ tap: [`hotbar_${record.selected + 1}`] });
		const deadline = (yield* Clock.currentTimeMillis) + WAIT_MS;

		while (Number(yield* entityValue(player, "SelectedItemSlot")) !== record.selected) {
			if ((yield* Clock.currentTimeMillis) >= deadline) return yield* failed("saved hotbar selection was not restored");
			yield* Effect.sleep("50 millis");
		}

		yield* setGameMode(player, record.mode);

		if (Number(yield* entityValue(player, "SelectedItemSlot")) !== record.selected) return yield* failed("restoring game mode changed the saved hotbar selection");
		yield* ensure(`execute in ${record.dimension} run tp ${player} ${record.pose.map(plain).join(" ")}`, "Teleported");

		if (record.world_ready || (yield* fs.exists(site.places.changes))) yield* restoreWorld(site.places, player, true);
		yield* fs.remove(path);
	});
