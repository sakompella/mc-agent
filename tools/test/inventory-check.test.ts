import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { BunServices } from "@effect/platform-bun";
import { GameConnection } from "@lamo/liveeval/game";
import { ARENA_BOX } from "@lamo/liveeval/scene";
import { placesOf, takeArena } from "@lamo/liveeval/world-backup";
import { Effect, Exit, type FileSystem, Layer, Schema } from "effect";
import { Bridge, BridgeUnavailable, type Json } from "../src/bridge.ts";
import { controlSession } from "../src/bridge-control.ts";
import { inventoryCheck, recorded } from "../src/inventory-check.ts";
import { driver, matches, type Screen, slotItems } from "../src/inventory-check-driver.ts";
import { BARRELS, PLAYER_SLOTS, plain, restoreFixture, saveFixture, setGameMode } from "../src/inventory-check-fixture.ts";
import { scriptedRcon } from "../src/testing/scripted-rcon.ts";

const DATA = "has the following entity data: ";

const scratch = (): string => mkdtempSync(join(tmpdir(), "inventory-check-"));

const siteIn = (root: string) => {
	mkdirSync(join(root, "run"), { recursive: true });

	return { out: join(root, "out"), places: placesOf(root, { name: "lamo", serverHost: "127.0.0.1", serverPort: 25565 }), player: "lamo" };
};

const Sent = Schema.Struct({ commandId: Schema.optional(Schema.String), input: Schema.optional(Schema.Json) });

const Tap = Schema.UndefinedOr(Schema.Struct({ tap: Schema.optional(Schema.Array(Schema.String)) }));

/** A client with the screens it is told to show, and the control routes of the mod: `tick` says how it ends each input. */
const fakeClient = (options: { readonly tick?: (input: Json | undefined) => "applied" | "rejected"; readonly lost?: boolean } = {}) => {
	const inputs: Array<Json | undefined> = [];
	const commands = new Map<string, { receipt: { commandId: string }; state: string }>();
	let posts = 0;

	const answer = (path: string, body: Json | undefined): Json => {
		const sent = Schema.decodeUnknownSync(Schema.UndefinedOr(Sent))(body);

		switch (path) {
			case "/screen":
				return { screen: "world", slots: [] };

			case "/control/acquire":
				return { session: "s1", generation: 1, lease: { id: "l" }, nowMs: 1000 };

			case "/control/renew":
				return { generation: 1, lease: { id: "l" }, nowMs: 1000 };

			case "/input": {
				const commandId = sent?.commandId ?? "";

				inputs.push(sent?.input);
				commands.set(commandId, { receipt: { commandId }, state: options.tick?.(sent?.input) ?? "applied" });

				return { commandId, result: "admitted" };
			}

			case "/control/status":
				return { commands: [...commands.values()] };

			default:
				return {};
		}
	};

	const layer = Layer.succeed(
		Bridge,
		Bridge.of({
			health: Effect.die("unused"),
			frame: () => Effect.succeed({ bytes: new Uint8Array([1]), frameId: 1, screenId: 17, capturedAtMs: Number.MAX_SAFE_INTEGER, ageMs: 0, encodeMs: 1, source: undefined }),
			call: (path, schema, body) => {
				if (path === "/input") posts += 1;

				return options.lost === true && path === "/input"
					? Effect.fail(new BridgeUnavailable({ url: "fake", reason: "lost acknowledgment" }))
					: Effect.orDie(Schema.decodeUnknownEffect(schema)(answer(path, body)));
			},
		}),
	);

	return { layer, inputs, posts: () => posts };
};

/** A game that answers each command as the server does, for a player who holds nothing and stands at the spawn. */
const fakeGame = (values: Readonly<Record<string, string>> = {}) =>
	scriptedRcon((command) => {
		const field = /^data get entity lamo (.+)$/.exec(command)?.[1];

		if (field !== undefined)
			return `lamo ${DATA}${values[field] ?? { Pos: "[900.5d, 77.0d, 101.5d]", Rotation: "[0.0f, 5.0f]", Dimension: '"minecraft:overworld"', playerGameType: "0", SelectedItemSlot: "0" }[field] ?? "0"}`;

		if (command.startsWith("execute if items")) return "Test failed";

		if (command.startsWith("clone")) return "Successfully cloned 5 blocks";

		if (command.startsWith("fill")) return "Successfully filled 5 blocks";

		if (command.startsWith("setblock")) return "Changed the block";

		if (command.startsWith("item replace")) return "Replaced a slot";

		return command.includes(" run tp ") ? "Teleported lamo" : "";
	});

const run = <A, E, R>(effect: Effect.Effect<A, E, R | FileSystem.FileSystem>, layer: Layer.Layer<R>) => Effect.runPromiseExit(effect.pipe(Effect.provide(layer), Effect.provide(BunServices.layer)));

const screen = (slots: ReadonlyArray<{ index: number; count?: number; name?: string }>): Screen => ({ screen: "inventory", slots });

const slotOf = (index: number, name: string | null, count: number) => (name === null ? { index, count } : { index, count, name });

test("empty slots are explicit and unnamed, so an absent slot cannot pass as empty", async () => {
	const expected = { 9: [null, 0], 36: ["oak_log", 1] } as const;
	const shown = screen([slotOf(9, null, 0), slotOf(36, "oak_log", 1)]);

	expect(await Effect.runPromise(matches(shown, expected))).toBe(true);
	expect(await Effect.runPromise(matches(screen([slotOf(36, "oak_log", 1)]), expected))).toBe(false);
	expect(await Effect.runPromise(matches(screen([{ index: 9, count: 0, name: "Air" }, slotOf(36, "oak_log", 1)]), expected))).toBe(false);
	expect(Exit.isFailure(await Effect.runPromiseExit(slotItems(screen([{ index: 9 }, { index: 9 }]))))).toBe(true);
});

test("a saved pose is told to tp as decimals without an exponent that read back as the pose", () => {
	hegel.test((tc) => {
		const exponent = tc.draw(gs.integers({ minValue: -12, maxValue: 8 }));
		const value = tc.draw(gs.floats({ minValue: -3e7, maxValue: 3e7, allowNan: false, allowInfinity: false })) * 10 ** Math.min(exponent, 0);

		expect(plain(value)).toMatch(/^-?[0-9]+\.[0-9]+$/);
		expect(Number(plain(value))).toBe(value);
	});

	expect(plain(0.0000001)).toBe("0.0000001");
	expect(plain(-0.000000025)).toBe("-0.000000025");
	expect(plain(77)).toBe("77.0");
	expect(plain(900.5)).toBe("900.5");
});

test("an input is sent once and the tick's outcome must be the expected one, whether it is refused or lost", async () => {
	const out = scratch();

	await Bun.write(join(out, "frames", ".keep"), "");
	const refusing = fakeClient({ tick: () => "rejected" });

	const outcomes = await run(
		Effect.scoped(
			Effect.gen(function* () {
				const driven = yield* driver(out, yield* controlSession());

				yield* driven.input({ click: { slot: 999, screen: 12 } }, true);

				return yield* Effect.exit(driven.input({ click: { slot: 1, screen: 12 } }));
			}),
		),
		refusing.layer,
	);

	expect(Exit.isSuccess(outcomes) && Exit.isFailure(outcomes.value) && outcomes.value.cause.toString().includes("rejected, expected applied")).toBe(true);
	expect(refusing.posts()).toBe(2);

	const lost = fakeClient({ lost: true });

	await run(
		Effect.scoped(
			Effect.gen(function* () {
				const driven = yield* driver(out, yield* controlSession());

				return yield* Effect.exit(driven.input({ tap: ["inventory"] }));
			}),
		),
		lost.layer,
	);
	expect(lost.posts()).toBe(1);
});

test("a click names the screen of a fresh frame and the slot, and nothing else of the game", async () => {
	const out = scratch();
	const client = fakeClient();

	await Bun.write(join(out, "frames", ".keep"), "");
	await run(
		Effect.scoped(
			Effect.gen(function* () {
				const driven = yield* driver(out, yield* controlSession());

				yield* driven.click(9, "move", { button: "right", shift: true });
			}),
		),
		client.layer,
	);

	expect(client.inputs).toEqual([{ click: { slot: 9, button: "right", shift: true, screen: 17 } }]);
	expect(existsSync(join(out, "frames", "001-move.png"))).toBe(true);
});

test("a restore that stops after a partial copy keeps its record, and the next one copies every slot", async () => {
	const root = scratch();
	const site = siteIn(root);
	const record = site.places.inventoryRecord;
	const client = fakeClient();
	let broken = true;
	let mode = 0;

	writeFileSync(record, JSON.stringify({ out: root, pose: [1, 2, 3, 4, 5], dimension: "minecraft:overworld", mode: 1, selected: 2, occupied: [0, 40], inventory_ready: true, world_ready: false }));

	const game = scriptedRcon((command) => {
		const entered = /^gamemode (\w+) lamo$/.exec(command)?.[1];

		if (entered !== undefined) mode = ["survival", "creative"].indexOf(entered);

		if (command.includes("weapon.offhand from block") && broken) return "No such slot";

		if (command.startsWith("item replace")) return "Replaced a slot";

		if (command.includes("playerGameType")) return `lamo ${DATA}${mode}`;

		if (command.includes("SelectedItemSlot")) return `lamo ${DATA}2`;

		return command.includes(" run tp ") ? "Teleported lamo" : "";
	});

	const restore = () =>
		run(
			Effect.scoped(
				Effect.gen(function* () {
					const driven = yield* driver(site.out, yield* controlSession());

					yield* restoreFixture(site, driven);
				}),
			),
			Layer.mergeAll(client.layer, game.layer),
		);

	await Bun.write(join(site.out, "frames", ".keep"), "");
	expect(Exit.isFailure(await restore())).toBe(true);
	expect(JSON.parse(readFileSync(record, "utf8")).inventory_ready).toBe(true);

	broken = false;
	expect(Exit.isSuccess(await restore())).toBe(true);
	expect(existsSync(record)).toBe(false);
	expect(game.commands.filter((command) => command.includes("hotbar.0 from block"))).toHaveLength(2);
	expect(game.commands.filter((command) => command.includes("weapon.offhand from block"))).toHaveLength(2);
	expect(client.inputs).toContainEqual({ tap: ["hotbar_3"] });
});

test("the hotbar slot is restored in survival before the saved mode, and read back after it", async () => {
	const root = scratch();
	const site = siteIn(root);
	const order: Array<string> = [];

	writeFileSync(
		site.places.inventoryRecord,
		JSON.stringify({ pose: [1, 2, 3, 4, 5], dimension: "minecraft:overworld", mode: 3, selected: 7, occupied: [], inventory_ready: false, world_ready: false }),
	);
	const client = fakeClient({ tick: (input) => (order.push(JSON.stringify(input)), "applied") });

	const game = scriptedRcon((command) => {
		order.push(command);

		if (command.includes("playerGameType")) return `lamo ${DATA}${order.includes("gamemode spectator lamo") ? 3 : 0}`;

		if (command.includes("SelectedItemSlot")) return `lamo ${DATA}7`;

		return command.includes(" run tp ") ? "Teleported lamo" : "";
	});

	await Bun.write(join(site.out, "frames", ".keep"), "");
	await run(
		Effect.scoped(
			Effect.gen(function* () {
				yield* restoreFixture(site, yield* driver(site.out, yield* controlSession()));
			}),
		),
		Layer.mergeAll(client.layer, game.layer),
	);

	const tap = order.indexOf(JSON.stringify({ tap: ["hotbar_8"] }));

	expect(order.indexOf("gamemode survival lamo")).toBeLessThan(tap);
	expect(tap).toBeLessThan(order.indexOf("gamemode spectator lamo"));
	expect(order.filter((command) => command.endsWith("SelectedItemSlot"))).toHaveLength(2);
	expect(existsSync(site.places.inventoryRecord)).toBe(false);
});

test("a game mode command that did nothing is accepted only when the mode was already right", async () => {
	const game = fakeGame({ playerGameType: "0" });

	expect(Exit.isSuccess(await run(setGameMode("lamo", 0), game.layer))).toBe(true);
	expect(game.commands[0]).toBe("gamemode survival lamo");
	expect(Exit.isFailure(await run(setGameMode("lamo", 1), game.layer))).toBe(true);
});

test("another run's spawnpoint record is refused, not adopted, before anything is saved", async () => {
	const root = scratch();
	const site = siteIn(root);
	const game = fakeGame();

	const respawn = site.places.respawnRecord("lamo", "lamo");

	await Bun.write(respawn, "unrelated evaluator recovery");

	const exit = await run(saveFixture(site), game.layer);

	expect(Exit.isFailure(exit) && exit.cause.toString()).toContain("unrestored fixture exists");
	expect(game.commands).toEqual([]);
	expect(readFileSync(respawn, "utf8")).toBe("unrelated evaluator recovery");
});

test("a check that fails after the fixture is up still puts the player and the arena back, and says so in its summary", async () => {
	const root = scratch();
	const site = siteIn(root);
	const client = fakeClient({ tick: (input) => (Schema.decodeUnknownSync(Tap)(input)?.tap?.includes("inventory") ? "rejected" : "applied") });
	const game = fakeGame();
	const connection = Layer.succeed(GameConnection, GameConnection.of({ rcon: game.layer }));

	const summary = await Effect.runPromise(
		recorded(site, (noted) => inventoryCheck({ site, arena: takeArena(site.places), summary: noted, restore: false })).pipe(
			Effect.provide(Layer.mergeAll(client.layer, connection)),
			Effect.provide(BunServices.layer),
		),
	);

	expect(summary).toMatchObject({ passed: false, cleanup: true, model_calls: 0 });
	expect(summary.error).toContain("rejected, expected applied");
	expect(summary.check_error).toBe(summary.error);
	expect(summary.cleanup_error).toBeUndefined();
	expect(existsSync(site.places.inventoryRecord)).toBe(false);
	expect(game.commands).toContain("clear lamo");
	expect(game.commands.some((command) => command.startsWith("clone ") && command.includes("2880"))).toBe(true);
	expect(JSON.parse(readFileSync(join(site.out, "summary.json"), "utf8"))).toMatchObject({ passed: false, cleanup: true });
	expect(readFileSync(join(site.out, "fixture.jsonl"), "utf8")).toContain('"command":"clear lamo"');
});

test("the fixture and the saved slots fit the arena and its two barrels", () => {
	const [x0, y0, z0, x1, y1, z1] = ARENA_BOX;

	for (const position of [...BARRELS, "900 77 104"]) {
		const [x = 0, y = 0, z = 0] = position.split(" ").map(Number);

		expect(x >= x0 && x <= x1 && y >= y0 && y <= y1 && z >= z0 && z <= z1).toBe(true);
	}

	expect(PLAYER_SLOTS).toHaveLength(41);
	expect(new Set(PLAYER_SLOTS).size).toBe(41);
	expect(PLAYER_SLOTS.length).toBeLessThanOrEqual(27 * BARRELS.length);
});
