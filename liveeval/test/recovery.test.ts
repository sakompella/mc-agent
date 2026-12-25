import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fixtureSet } from "@lamo/tools/testing/fixture-set";
import { Effect, type Schema } from "effect";
import { arenaStage } from "../src/arena-stage.ts";
import { benchStage, restoreLeftovers } from "../src/bench-stage.ts";
import { drawTask, taskNamed } from "../src/bench-tasks.ts";
import { human } from "../src/contestant.ts";
import { FREEZE, UNFREEZE } from "../src/pause.ts";
import { drawScene } from "../src/scene-draw.ts";
import type { Site } from "../src/stage.ts";
import { TASKS } from "../src/tasks.ts";
import { REGION, serverPlaces, takeArena } from "../src/world-backup.ts";
import { PLAYER, rig } from "./runner-rig.ts";

/** What the next run, or `liveeval restore`, does on a server a killed run left as it was. */

/** Nothing listens on port 9: a stage's set-up and build use no bridge. */
const NO_BRIDGE = "http://127.0.0.1:9";

/** Writes `record` at `path`, as a run that was killed left it. */
const left = (path: string, record: Schema.JsonObject): void => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(record));
};

const arenaOn = (site: Site) =>
	Effect.gen(function* () {
		return yield* arenaStage(site, yield* drawScene("early_game", 0), TASKS.table, yield* human(PLAYER, { host: "localhost", port: 25565 }), { seconds: 5 });
	});

const benchOn = (site: Site) =>
	Effect.gen(function* () {
		const task = taskNamed("M3");

		if (task === undefined) throw new RangeError("no task M3");
		const template = { name: "M3", task: "M3", seed: 1, start: [0, 0] as const, sha256: "a".repeat(64), built_at: "2026-12-24T00:00:00Z", paper: null, scan: {} };

		return yield* benchStage(site, { task, seed: 0, draw: yield* drawTask(task, 0), template, templates: site.root, server: site.root }, yield* human(PLAYER, { host: "localhost", port: 25565 }), {});
	});

/** Whether the last word of `commands` on the server's ticks before the first that matches `until` lets them run. */
const runsBefore = (commands: ReadonlyArray<string>, until: RegExp): boolean => {
	const start = commands.findIndex((command) => until.test(command));

	return start > 0 && commands.slice(0, start).findLast((command) => command === FREEZE || command === UNFREEZE) === UNFREEZE;
};

test("a server that a killed bench run left frozen runs again before an arena run builds its scene (#345)", async () => {
	const { site, game, services } = rig(NO_BRIDGE);

	left(site.places.benchWorld, { world: "bench_task", run_dir: "x", frozen: true });

	await Effect.gen(function* () {
		const stage = yield* arenaOn(site);

		yield* stage.setUp();
		yield* stage.build([PLAYER]);
	}).pipe(Effect.provide(game.layer), Effect.provide(services), Effect.runPromise);

	expect(runsBefore(game.commands, /^tp /)).toBe(true);
});

test("a server that a killed arena run left frozen runs again before a bench run unloads and builds its world (#345)", async () => {
	const { site, game, services } = rig(NO_BRIDGE);

	left(site.places.changes, { box: REGION, backup_dx: 2000, shell: true, frozen: true });

	await Effect.gen(function* () {
		const stage = yield* benchOn(site);

		// The template is not on disk, so the set-up ends after it took the last run's world down.
		yield* Effect.exit(stage.setUp(site.root));
	}).pipe(Effect.provide(game.layer), Effect.provide(services), Effect.runPromise);

	expect(runsBefore(game.commands, /^lamo world unload/)).toBe(true);
});

test("restore unfreezes the server and takes down the task world a killed bench run left up, once (#345)", async () => {
	const { site, game, services } = rig(NO_BRIDGE);
	const restore = () => restoreLeftovers(site.places, site.set.player).pipe(Effect.provide(game.layer), Effect.provide(services), Effect.runPromise);

	left(site.places.benchWorld, { world: "bench_task", run_dir: "x", frozen: true });
	await restore();

	expect(runsBefore(game.commands, /^lamo world unload/)).toBe(true);
	expect(existsSync(site.places.benchWorld)).toBe(false);

	const first = game.commands.length;

	await restore();
	expect(game.commands.slice(first).filter((command) => command.startsWith("lamo world"))).toEqual([]);
});

test("restore still takes the task world down when the arena cannot be put back, and says why it could not (#345)", async () => {
	const { site, game, services } = rig(NO_BRIDGE, (command) => command.startsWith("clone "));

	left(site.places.changes, { box: REGION, backup_dx: 2000, shell: true });
	left(site.places.benchWorld, { world: "bench_task", run_dir: "x" });
	const exit = await restoreLeftovers(site.places, site.set.player).pipe(Effect.exit, Effect.provide(game.layer), Effect.provide(services), Effect.runPromise);

	expect(String(exit)).toContain("arena: ");
	expect(existsSync(site.places.changes)).toBe(true);
	expect(existsSync(site.places.benchWorld)).toBe(false);
});

test("a server that a run killed while it copied its world left not saving saves again before the next run, and after restore (#345)", async () => {
	for (const record of ["benchWorld", "changes"] as const) {
		const { site, game, services } = rig(NO_BRIDGE);

		left(site.places[record], record === "benchWorld" ? { world: "bench_task", run_dir: "x" } : { box: REGION, backup_dx: 2000, shell: true });
		await restoreLeftovers(site.places, site.set.player).pipe(Effect.provide(game.layer), Effect.provide(services), Effect.runPromise);
		expect(game.commands).toContain("save-on");
	}

	const { site, game, services } = rig(NO_BRIDGE);

	await Effect.gen(function* () {
		yield* Effect.exit((yield* benchOn(site)).setUp(site.root));
	}).pipe(Effect.provide(game.layer), Effect.provide(services), Effect.runPromise);
	expect(game.commands).toContain("save-on");
});

/** A new site whose checkout has `lamo_t` and `lamo_u` on one server and `lamo_v` on another, and `on`, which runs a program on one of them as `liveeval` does: with the arena taken. */
const threeSets = async () => {
	const { site, game, services } = rig(NO_BRIDGE);

	mkdirSync(join(site.root, "run", "sets"), { recursive: true });

	const portOf = (name: string): number => (name === "lamo_v" ? 25566 : 25565);

	for (const name of ["lamo_t", "lamo_u", "lamo_v"]) writeFileSync(join(site.root, "run", "sets", `${name}.env`), `MC_SERVER_HOST=127.0.0.1\nMC_SERVER_PORT=${portOf(name)}\n`);

	/** The site of set `name`, whose server the environment may put on another `port` than its file says. */
	const siteOf = async (name: string, port: number = portOf(name)): Promise<Site> => {
		const set = fixtureSet({ name, player: name, serverPort: port });
		const places = await serverPlaces(site.root, set).pipe(Effect.provide(services), Effect.runPromise);

		return { ...site, set, places };
	};

	/** The commands the arena set-up of a run on set `name` sent. */
	const setUpOn = async (name: string, port?: number): Promise<ReadonlyArray<string>> => {
		const played = await siteOf(name, port);
		const before = game.commands.length;

		await Effect.gen(function* () {
			yield* takeArena(played.places);
			yield* (yield* arenaOn(played)).setUp();
		}).pipe(Effect.scoped, Effect.provide(game.layer), Effect.provide(services), Effect.runPromise);

		return game.commands.slice(before);
	};

	return { root: site.root, siteOf, setUpOn };
};

/** What the clones among `commands` do, in the order each first came: `restore` copies the backup back, `save` the arena away. */
const copies = (commands: ReadonlyArray<string>): ReadonlyArray<string> => [
	...new Set(commands.flatMap((command) => (command.startsWith("clone ") ? [Number(command.split(" ")[1]) > 1500 ? "restore" : "save"] : []))),
];

/** Where set `name` kept its own records before they were the server's. */
const oldRecord = (root: string, name: string, record: string): string => join(root, "logs", "agent", "sets", name, record);

const COMPLETE = { box: [...REGION], backup_dx: 2000, shell: true };

test("a run on another set of the server puts back the arena of a run that died with its scene up, before it saves its own (#345)", async () => {
	const { setUpOn } = await threeSets();

	expect(copies(await setUpOn("lamo_t"))).toEqual(["save"]);
	expect(copies(await setUpOn("lamo_u"))).toEqual(["restore", "save"]);
	expect(copies(await setUpOn("lamo_v"))).toEqual(["save"]);
});

test("a record a set kept of its own, from before the records were the server's, is restored by the next run on any set of its server and by no other (#345)", async () => {
	const { root, setUpOn } = await threeSets();
	const old = oldRecord(root, "lamo_t", "live_world_changes.json");

	left(old, COMPLETE);

	expect(copies(await setUpOn("lamo_v"))).toEqual(["save"]);
	expect(existsSync(old)).toBe(true);
	expect(copies(await setUpOn("lamo_u"))).toEqual(["restore", "save"]);
	expect(existsSync(old)).toBe(false);
});

test("an old record stays its set's own while the environment puts the set on another server, and the next run on the set's own server restores it (#345)", async () => {
	const { root, setUpOn } = await threeSets();
	const old = oldRecord(root, "lamo_t", "live_world_changes.json");

	left(old, COMPLETE);

	expect(copies(await setUpOn("lamo_t", 25566))).toEqual(["save"]);
	expect(existsSync(old)).toBe(true);
	expect(copies(await setUpOn("lamo_t"))).toEqual(["restore", "save"]);
});

test("restore loads the arena's chunks and the backup's first, which a server that restarted no longer holds loaded (#345)", async () => {
	let loads = 0;

	const { site, game, services } = rig(NO_BRIDGE, (command) => {
		if (command.startsWith("forceload add ")) loads += 1;

		return command.startsWith("clone ") && loads < 2;
	});

	left(site.places.changes, COMPLETE);
	await restoreLeftovers(site.places, site.set.player).pipe(Effect.provide(game.layer), Effect.provide(services), Effect.runPromise);

	expect(copies(game.commands)).toEqual(["restore"]);
	expect(existsSync(site.places.changes)).toBe(false);
	expect(game.commands.filter((command) => command.startsWith("forceload remove "))).toEqual(
		game.commands.flatMap((command) => (command.startsWith("forceload add ") ? [command.replace(" add ", " remove ")] : [])).toReversed(),
	);
});

test("a record whose backup another run has cleared since does not put the cleared box over the arena: restore says so and keeps it (#345)", async () => {
	const { site, game, services } = rig(NO_BRIDGE, (command) => command.startsWith("execute if block 2"));

	left(site.places.changes, COMPLETE);
	const exit = await restoreLeftovers(site.places, site.set.player).pipe(Effect.exit, Effect.provide(game.layer), Effect.provide(services), Effect.runPromise);

	expect(String(exit)).toContain("has no backup any more");
	expect(game.commands.filter((command) => /^(?:clone|fill|kill) /.test(command))).toEqual([]);
	expect(existsSync(site.places.changes)).toBe(true);
	expect(game.commands.filter((command) => command.startsWith("forceload remove ")).length).toBe(2);
});

test("a restore killed while it clears the backup is finished by the next one, which does not copy the half-cleared backup over the arena (#345)", async () => {
	let kills = true;

	const { site, game, services } = rig(NO_BRIDGE, (command) => {
		if (kills && command.startsWith("fill ") && command.endsWith(" air")) throw new Error("killed");

		return false;
	});

	const restore = () => restoreLeftovers(site.places, site.set.player).pipe(Effect.exit, Effect.provide(game.layer), Effect.provide(services), Effect.runPromise);

	left(site.places.changes, COMPLETE);
	await restore();
	expect(copies(game.commands)).toEqual(["restore"]);
	expect(existsSync(site.places.changes)).toBe(true);

	const first = game.commands.length;

	kills = false;
	await restore();
	expect(copies(game.commands.slice(first))).toEqual([]);
	expect(game.commands.slice(first).filter((command) => command.startsWith("fill ") && command.endsWith(" air")).length).toBeGreaterThan(6);
	expect(existsSync(site.places.changes)).toBe(false);
});

test("of two old records on one server, whose backups are in one place, only the newer is restored: a second restore would copy the cleared backup over the arena (#345)", async () => {
	const { root, siteOf, setUpOn } = await threeSets();
	const [older, newer] = ["lamo_t", "lamo_u"].map((name) => oldRecord(root, name, "live_world_changes.json"));

	if (older === undefined || newer === undefined) throw new RangeError("no paths");
	left(older, { ...COMPLETE, saving: true });
	left(newer, COMPLETE);
	utimesSync(older, 1000, 1000);

	expect(copies(await setUpOn("lamo_t"))).toEqual(["restore", "save"]);
	expect([existsSync(older), existsSync(newer)]).toEqual([false, false]);
	expect(JSON.parse(readFileSync((await siteOf("lamo_u")).places.changes, "utf8"))).toEqual(COMPLETE);
});

test("restore takes down the task world an old record of another set of the server names (#345)", async () => {
	const { root, siteOf } = await threeSets();
	const { game, services } = rig(NO_BRIDGE);
	const { places, set } = await siteOf("lamo_t");

	left(oldRecord(root, "lamo_u", "bench_world.json"), { world: "bench_task", run_dir: "x" });
	await Effect.andThen(takeArena(places), restoreLeftovers(places, set.player)).pipe(Effect.scoped, Effect.provide(game.layer), Effect.provide(services), Effect.runPromise);

	expect(game.commands).toContain("lamo world unload bench_task discard");
	expect(existsSync(oldRecord(root, "lamo_u", "bench_world.json"))).toBe(false);
	expect(existsSync(places.benchWorld)).toBe(false);
});

test("a run is refused while an inventory check of any set on the server keeps a player's items in the arena (#345)", async () => {
	const { siteOf, setUpOn } = await threeSets();

	left((await siteOf("lamo_t")).places.inventoryRecord, {});

	expect(setUpOn("lamo_u")).rejects.toThrow("LAMO_SET=lamo_t bun tools/src/inventory-check.ts --restore");
	expect(copies(await setUpOn("lamo_v"))).toEqual(["save"]);
});
