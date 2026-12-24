import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Effect, type Schema } from "effect";
import { arenaStage } from "../src/arena-stage.ts";
import { benchStage, restoreLeftovers } from "../src/bench-stage.ts";
import { drawTask, taskNamed } from "../src/bench-tasks.ts";
import { human } from "../src/contestant.ts";
import { FREEZE, UNFREEZE } from "../src/pause.ts";
import { drawScene } from "../src/scene-draw.ts";
import type { Site } from "../src/stage.ts";
import { TASKS } from "../src/tasks.ts";
import { REGION } from "../src/world-backup.ts";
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
