import { join, resolve } from "node:path";
import { arenaLock } from "@lamo/liveeval/arena-lock";
import { GameConnection } from "@lamo/liveeval/game";
import { round } from "@lamo/core/python-numbers";
import { ARENA_BOX } from "@lamo/liveeval/scene";
import { type Places, placesOf, restoreWorld, saveWorld, writeAtomic } from "@lamo/liveeval/world-backup";
import { Cause, Clock, Duration, Effect, Exit, FileSystem, Layer, Option, Schema, type Types } from "effect";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { Bridge, type Json } from "./bridge.ts";
import { type ControlSession, controlSession } from "./bridge-control.ts";
import { Rcon, rconTarget } from "./rcon.ts";
import { GameSet, Sets } from "./site.ts";
import { CHECKOUT, fail, runTool } from "./tool.ts";

const TOOL = "inventory-check";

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

const WAIT_MS = 5000;

const DATA = "has the following entity data: ";

const NUMBER = /(-?[\d.]+(?:[eE][-+]?\d+)?)/g;

const DIMENSION = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/;

export class CheckFailed extends Schema.TaggedError<CheckFailed>()("CheckFailed", { reason: Schema.String }) {
	override get message(): string {
		return this.reason;
	}
}

const failed = (reason: string) => new CheckFailed({ reason });

const Slot = Schema.StructWithRest(Schema.Struct({ index: Schema.Int, count: Schema.optionalKey(Schema.Number), name: Schema.optionalKey(Schema.String) }), [
	Schema.Record(Schema.String, Schema.Unknown),
]);

/** What `GET /screen` says: the open screen and, on a menu, every slot, the empty ones too. */
export const Screen = Schema.StructWithRest(Schema.Struct({ screen: Schema.optionalKey(Schema.String), slots: Schema.optionalKey(Schema.Array(Slot)) }), [
	Schema.Record(Schema.String, Schema.Unknown),
]);

export type Screen = typeof Screen.Type;

/** The item name and count a slot must show; an empty slot is `[null, 0]` and must name nothing. */
export type Expected = Readonly<Record<number, readonly [name: string | null, count: number]>>;

/** The screen's slots by index. Empty slots are explicit, so an absent slot cannot pass as empty. */
export const slotItems = (screen: Screen): Effect.Effect<ReadonlyMap<number, typeof Slot.Type>, CheckFailed> =>
	Effect.gen(function* () {
		const slots = screen.slots ?? [];
		const indexed = new Map(slots.map((slot) => [slot.index, slot]));

		if (indexed.size !== slots.length) return yield* failed("duplicate menu slot index");

		return indexed;
	});

export const matches = (screen: Screen, expected: Expected): Effect.Effect<boolean, CheckFailed> =>
	Effect.map(slotItems(screen), (slots) =>
		Object.entries(expected).every(([index, [name, count]]) => {
			const slot = slots.get(Number(index));

			return slot !== undefined && slot.count === count && (count > 0 ? slot.name === name : !("name" in slot));
		}),
	);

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

const jsonText = <A>(value: A): string => `${JSON.stringify(value, null, 2)}\n`;

const writeJson = <A>(path: string, value: A) => writeAtomic(path, jsonText(value));

const appendJson = <A>(path: string, value: A) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		yield* fs.writeFileString(path, `${JSON.stringify(value)}\n`, { flag: "a" });
	});

const seconds = Effect.map(Clock.currentTimeMillis, (ms) => ms / 1000);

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

/** Every command and its reply is appended to `file`. */
export const loggedRcon = (file: string): Layer.Layer<Rcon, never, Rcon | FileSystem.FileSystem> =>
	Layer.effect(
		Rcon,
		Effect.gen(function* () {
			const inner = yield* Rcon;
			const fs = yield* FileSystem.FileSystem;

			return Rcon.of({
				command: (text) =>
					Effect.tap(inner.command(text), (reply) => Effect.flatMap(seconds, (at) => fs.writeFileString(file, `${JSON.stringify({ at, command: text, reply })}\n`, { flag: "a" })).pipe(Effect.orDie)),
			});
		}),
	);

/** The client as the check drives it: the screen it reads, the frames it keeps, and the inputs it sends, each logged under `out`. */
export type Driver = Effect.Success<ReturnType<typeof driver>>;

export const driver = (out: string, control: ControlSession) =>
	Effect.gen(function* () {
		const bridge = yield* Bridge;
		const fs = yield* FileSystem.FileSystem;
		let frameNumber = 0;

		const frame = (label: string) =>
			Effect.gen(function* () {
				const requested = yield* Clock.currentTimeMillis;

				while (true) {
					const got = yield* bridge.frame({ format: "png", size: { width: 640, height: 360 }, level: 1 });

					if (got.capturedAtMs >= requested) {
						frameNumber += 1;
						const name = `${String(frameNumber).padStart(3, "0")}-${label}`;

						yield* fs.writeFile(`${out}/frames/${name}.png`, got.bytes);
						yield* writeJson(`${out}/frames/${name}.json`, {
							"X-Frame-Id": String(got.frameId),
							"X-Screen-Id": String(got.screenId),
							"X-Captured-At-Ms": String(got.capturedAtMs),
							"X-Encode-Ms": String(got.encodeMs),
							"X-Source-Width": got.source === undefined ? null : String(got.source.width),
							"X-Source-Height": got.source === undefined ? null : String(got.source.height),
						});

						return got.screenId;
					}

					if ((yield* Clock.currentTimeMillis) >= requested + WAIT_MS) return yield* failed("fresh frame timed out");
					yield* Effect.sleep("50 millis");
				}
			});

		/** Sends one input, once: the tick's outcome must be the expected one, and a lost answer is not retried. */
		const input = (body: Json, refused = false) =>
			Effect.gen(function* () {
				yield* Effect.flatMap(seconds, (at) => appendJson(`${out}/actions.jsonl`, { at, input: body, expect_refused: refused }));
				const record = yield* control.apply(body);

				yield* appendJson(`${out}/actions.jsonl`, { record });
				const expected = refused ? "rejected" : "applied";

				if (record.state !== expected) return yield* failed(`input ${record.receipt.commandId}: ${record.state}, expected ${expected}`);
			});

		/** A click on a menu slot, for the screen of a fresh frame unless `screen` names the one it was meant for. */
		const click = (slot: number, label: string, options: { readonly button?: "left" | "right"; readonly shift?: boolean; readonly screen?: number; readonly refused?: boolean } = {}) =>
			Effect.gen(function* () {
				const identity = options.screen ?? (yield* frame(label));

				yield* input({ click: { slot, button: options.button ?? "left", shift: options.shift ?? false, screen: identity } }, options.refused ?? false);
			});

		const waitScreen = (kind: string, label: string, expected?: Expected) =>
			Effect.gen(function* () {
				const deadline = (yield* Clock.currentTimeMillis) + WAIT_MS;
				let last: Screen = {};

				while ((yield* Clock.currentTimeMillis) < deadline) {
					last = yield* bridge.call("/screen", Screen);

					if (last.screen === kind && (expected === undefined || (yield* matches(last, expected)))) {
						yield* writeJson(`${out}/${label}.screen.json`, last);
						yield* frame(label);
						yield* appendJson(`${out}/checks.jsonl`, { check: label, passed: true, screen: last });

						return last;
					}

					yield* Effect.sleep("100 millis");
				}

				yield* appendJson(`${out}/checks.jsonl`, { check: label, passed: false, screen: last, expected });
				yield* frame(`${label}-failed`);

				return yield* failed(`${label}: expected ${kind} with ${JSON.stringify(expected)}, got ${JSON.stringify(last)}`);
			});

		return { frame, input, click, waitScreen };
	});

const entityValue = (player: string, path: string) =>
	Effect.gen(function* () {
		const reply = yield* send(`data get entity ${player} ${path}`);
		const at = reply.indexOf(DATA);

		if (at < 0) return yield* failed(`cannot save player ${path}: ${reply}`);

		return reply.slice(at + DATA.length).trim();
	});

const requireCleanFixture = (site: Site) =>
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

/** Inventory, a chest and the 2x2 crafting grid, by left, right and shift clicks: stale and invalid clicks are refused, and one log becomes four planks. */
export const exercise = (driven: Driver) =>
	Effect.gen(function* () {
		const { input, waitScreen, click, frame } = driven;

		yield* input({ tap: ["inventory"] });
		yield* waitScreen("inventory", "fixture-inventory", { 36: ["Oak Log", 1], 37: ["Cobblestone", 8], 9: [null, 0] });
		const oldScreen = yield* frame("before-reopen");

		yield* input({ tap: ["close_screen"] });
		yield* waitScreen("world", "closed-inventory");
		yield* input({ tap: ["inventory"] });
		yield* waitScreen("inventory", "reopened-inventory");
		yield* click(36, "stale-screen", { screen: oldScreen, refused: true });
		yield* waitScreen("inventory", "stale-click-unchanged", { 36: ["Oak Log", 1], 9: [null, 0] });
		yield* click(999, "invalid-slot", { refused: true });
		yield* waitScreen("inventory", "invalid-click-unchanged", { 36: ["Oak Log", 1] });
		yield* click(36, "pick-log");
		yield* click(9, "place-log-main");
		yield* waitScreen("inventory", "hotbar-to-main", { 36: [null, 0], 9: ["Oak Log", 1] });
		yield* click(37, "split-stone", { button: "right" });
		yield* click(10, "place-half");
		yield* waitScreen("inventory", "right-split", { 37: ["Cobblestone", 4], 10: ["Cobblestone", 4] });
		yield* click(10, "quick-move-half", { shift: true });
		yield* waitScreen("inventory", "shift-merge", { 37: ["Cobblestone", 8], 10: [null, 0] });
		yield* input({ tap: ["close_screen"] });
		yield* waitScreen("world", "before-chest");
		yield* input({ tap: ["use"] });
		yield* waitScreen("container", "chest-open", { 0: [null, 0], 27: ["Oak Log", 1] });
		yield* click(27, "pick-log-main");
		yield* click(0, "place-log-chest");
		yield* waitScreen("container", "main-to-chest", { 0: ["Oak Log", 1], 27: [null, 0] });
		yield* click(0, "pick-log-chest");
		yield* click(54, "place-log-hotbar");
		yield* waitScreen("container", "chest-to-hotbar", { 0: [null, 0], 54: ["Oak Log", 1] });
		yield* input({ tap: ["close_screen"] });
		yield* waitScreen("world", "before-crafting");
		yield* input({ tap: ["inventory"] });
		yield* waitScreen("inventory", "crafting-open", { 36: ["Oak Log", 1], 1: [null, 0] });
		yield* click(36, "pick-crafting-log");
		yield* click(1, "place-crafting-log");
		yield* waitScreen("inventory", "recipe-preview", { 1: ["Oak Log", 1], 0: ["Oak Planks", 4] });
		yield* click(0, "take-planks");
		yield* click(36, "place-planks");
		yield* waitScreen("inventory", "crafted-four-planks", { 0: [null, 0], 1: [null, 0], 36: ["Oak Planks", 4] });
		yield* input({ tap: ["close_screen"] });
		yield* waitScreen("world", "finished");
	});

/** What a check run says of itself, written to `summary.json` when it ends. */
export interface Summary {
	passed: boolean;
	cleanup: boolean;
	readonly model_calls: 0;
	readonly started: number;
	check_error?: string;
	cleanup_error?: string;
	error?: string;
	recovery_record?: string | null;
	seconds?: number;
}

/** Why a run stopped, as the message it would print. */
export const describe = (cause: Cause.Cause<unknown>): string => {
	if (Cause.hasInterruptsOnly(cause)) return "interrupted";
	const error = Cause.squash(cause);

	return (error instanceof Error ? error.message || error.name : String(error)) || "error";
};

export interface Options {
	readonly site: Site;
	readonly summary: Summary;
	/** Recover a fixture an interrupted check left, instead of checking. */
	readonly restore: boolean;
}

/**
 * Holds the arena and the control of the bridge, then checks, or with `restore` only recovers a fixture. The fixture is restored whether the
 * check passed, failed or was interrupted; if that fails too, the cleanup's error is the one reported, and the check's is kept in the summary.
 */
export const inventoryCheck = (options: Options) =>
	Effect.scoped(
		Effect.gen(function* () {
			const { site, summary } = options;
			const fs = yield* FileSystem.FileSystem;

			yield* arenaLock(site.places.arenaLock);

			const work = Effect.scoped(
				Effect.gen(function* () {
					const control = yield* controlSession({ wait: Duration.millis(WAIT_MS) });
					const driven = yield* driver(site.out, control);

					if (options.restore) {
						if (!(yield* fs.exists(site.places.inventoryRecord)) && (yield* fs.exists(site.places.changes))) return yield* failed("arena record is not this check's; use bun run liveeval restore");

						return yield* restoreFixture(site, driven);
					}

					yield* driven.waitScreen("world", "preflight");
					yield* requireCleanFixture(site);

					const check = Effect.gen(function* () {
						yield* saveFixture(site);
						yield* exercise(driven);
						const item = yield* entityValue(site.player, "Inventory[{Slot:0b}].id");
						const count = yield* entityValue(site.player, "Inventory[{Slot:0b}].count");
						const passed = item === '"minecraft:oak_planks"' && count === "4";

						yield* appendJson(`${site.out}/checks.jsonl`, { check: "server-crafted-four-planks", passed, item, count });

						if (!passed) return yield* failed("server did not confirm four crafted oak planks");
					});

					yield* Effect.uninterruptibleMask((interruptible) =>
						Effect.gen(function* () {
							const checked = yield* Effect.exit(interruptible(check));

							if (Exit.isFailure(checked)) summary.check_error = describe(checked.cause);
							const restored = yield* Effect.exit(restoreFixture(site, driven));

							if (Exit.isFailure(restored)) {
								summary.cleanup_error = describe(restored.cause);

								return yield* Effect.failCause(restored.cause);
							}

							yield* checked;
						}),
					);
				}),
			);

			yield* GameConnection.use(({ rcon }) => Effect.provide(work, Layer.provide(loggedRcon(`${site.out}/fixture.jsonl`), rcon)));
		}),
	);

/** Makes `site.out` and writes `summary.json` however `program` ends. A failed program is a failed check, not a failed tool. */
export const recorded = <E, R>(site: Site, program: (summary: Summary) => Effect.Effect<void, E, R>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		if (yield* fs.exists(site.out)) return yield* fail(TOOL, `${site.out} exists; the check needs a new directory`);
		yield* fs.makeDirectory(`${site.out}/frames`, { recursive: true });
		const summary: Summary = { passed: false, cleanup: false, model_calls: 0, started: yield* seconds };
		const record = site.places.inventoryRecord;

		const finish = (exit: Exit.Exit<void, E>) =>
			Effect.gen(function* () {
				const left = yield* fs.exists(record);

				if (Exit.isSuccess(exit)) summary.passed = true;
				else {
					summary.error = describe(exit.cause);
					summary.recovery_record = left ? record : null;
				}

				summary.cleanup = !left && !(yield* fs.exists(site.places.changes));
				summary.seconds = round((yield* seconds) - summary.started, 2);
				yield* writeJson(`${site.out}/summary.json`, summary);
			}).pipe(Effect.orDie);

		yield* Effect.exit(Effect.onExit(program(summary), finish));

		return summary;
	});

if (import.meta.main) {
	const command = Command.make(
		TOOL,
		{
			out: Flag.String("out").pipe(Flag.optional, Flag.withDescription("a new run directory, default logs/runs/<timestamp>-inventory")),
			runDir: Flag.String("run-dir").pipe(Flag.optional, Flag.withDescription("the same as --out")),
			bridge: Flag.String("bridge").pipe(Flag.optional, Flag.withDescription("the bridge's URL, default the set's")),
			tokenFile: Flag.String("token-file").pipe(Flag.optional, Flag.withDescription("the bridge's token file, default the set's")),
			restore: Flag.Boolean("restore").pipe(Flag.withDescription("recover a fixture left by an interrupted check")),
		},
		(flags) =>
			Effect.gen(function* () {
				const set = yield* (yield* Sets).selected;
				const target = yield* rconTarget(set, CHECKOUT);

				const bridged = new GameSet({
					...set,
					bridgeUrl: Option.getOrElse(flags.bridge, () => set.bridgeUrl),
					bridgeTokenFile: Option.match(flags.tokenFile, { onNone: () => set.bridgeTokenFile, onSome: (file) => resolve(file) }),
				});

				const stamp = new Date()
					.toISOString()
					.replace(/[-:]/g, "")
					.replace(/\.(\d{3})Z$/, "-$1000")
					.replace("T", "-");

				const out = Option.getOrElse(
					Option.orElse(flags.out, () => flags.runDir),
					() => join(CHECKOUT, "logs", "runs", `${stamp}-inventory`),
				);

				const site = { out, places: placesOf(CHECKOUT, set), player: set.player };

				const services = Layer.mergeAll(Layer.succeed(GameConnection, GameConnection.of({ rcon: Rcon.layer(target) })), Bridge.layer(bridged).pipe(Layer.provide(FetchHttpClient.layer)));

				const summary = yield* recorded(site, (noted) => inventoryCheck({ site, summary: noted, restore: flags.restore }).pipe(Effect.provide(services)));

				yield* Effect.sync(() => {
					console.log(`${out}: ${summary.passed ? "PASS" : "FAIL"}`);

					if (summary.error !== undefined) console.error(summary.error);
					process.exitCode = summary.passed ? 0 : 1;
				});
			}).pipe(Effect.provide(Sets.layer(CHECKOUT, process.env))),
	);

	runTool(Command.run(command, { version: "0.0.0" }));
}
