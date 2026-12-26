import { expect, test } from "bun:test";
import { Effect } from "effect";
import { benchStage, freeStage, takeDownTaskWorld } from "../src/bench-stage.ts";
import { drawTask, rulesCommands, startAt, taskNamed, WORLD_KEY } from "../src/bench-tasks.ts";
import { human } from "../src/contestant.ts";
import { atTickRate } from "../src/stage.ts";
import { respawnAt, respawnCommand } from "../src/world-backup.ts";
import { PLAYER, rig } from "./runner-rig.ts";

/** Nothing listens on port 9: a stage's set-up and build use no bridge. */
const NO_BRIDGE = "http://127.0.0.1:9";

test("free play applies its rules, defaults to normal/noon, and versions different rules separately", async () => {
	const { site, game, services } = rig(NO_BRIDGE);
	const template = { name: "free", task: "free", seed: 1, start: [0, 0] as const, sha256: "a".repeat(64), built_at: "2026-10-28T00:00:00Z", paper: null, scan: {} };
	const rules = { difficulty: "easy", time: 0, daylight_cycle: true, mobs: true, kit: [], one_life: false };

	const observed = await Effect.gen(function* () {
		const person = yield* human(PLAYER, { host: "localhost", port: 25565 });
		const free = { objective: "Make an iron sword.", advancement: undefined, template, templates: site.root, server: site.root };
		const ordinary = yield* freeStage(site, free, person, { seconds: 10800 });
		const custom = yield* freeStage(site, { ...free, rules }, person, { seconds: 10800 });

		yield* ordinary.build([PLAYER], site.root, () => Effect.void);
		yield* ordinary.started;
		const defaults = [...game.commands];

		yield* custom.build([PLAYER], site.root, () => Effect.void);
		yield* custom.started;

		return { defaults, custom: game.commands.slice(defaults.length), ordinary, overridden: custom };
	}).pipe(Effect.provide(game.layer), Effect.provide(services), Effect.runPromise);

	expect(observed.defaults).toContain("execute in minecraft:bench_task run difficulty normal");
	expect(observed.defaults).toContain("execute in minecraft:bench_task run time set 6000");
	expect(observed.custom).toContain("execute in minecraft:bench_task run difficulty easy");
	expect(observed.custom).toContain("execute in minecraft:bench_task run time set 0");
	expect(observed.overridden.task.version).not.toBe(observed.ordinary.task.version);
});

test("free play records the rules its task world was given, phantoms off among them", async () => {
	const { site, game, services } = rig(NO_BRIDGE);
	const template = { name: "free", task: "free", seed: 1, start: [0, 0] as const, sha256: "a".repeat(64), built_at: "2026-10-28T00:00:00Z", paper: null, scan: {} };

	const { stage, sent } = await Effect.gen(function* () {
		const person = yield* human(PLAYER, { host: "localhost", port: 25565 });
		const free = yield* freeStage(site, { objective: "Dig.", advancement: undefined, template, templates: site.root, server: site.root }, person, { seconds: 600 });

		yield* free.build([PLAYER], site.root, () => Effect.void);

		return { stage: free, sent: [...game.commands] };
	}).pipe(Effect.provide(game.layer), Effect.provide(services), Effect.runPromise);

	expect(stage.restoration.world_settings).toContain("execute in minecraft:bench_task run difficulty normal");
	expect(stage.restoration.world_settings).toContain("execute in minecraft:bench_task run gamerule spawn_phantoms false");
	expect(sent).toEqual(expect.arrayContaining([...stage.restoration.world_settings]));
});

test("a free play whose agent is told milestones is another task version than one whose agent is not (#336)", async () => {
	const { site, services } = rig(NO_BRIDGE);
	const template = { name: "free", task: "free", seed: 1, start: [0, 0] as const, sha256: "a".repeat(64), built_at: "2026-12-24T00:00:00Z", paper: null, scan: {} };

	const versions = await Effect.gen(function* () {
		const person = yield* human(PLAYER, { host: "localhost", port: 25565 });
		const free = { objective: "Make an iron sword.", advancement: undefined, template, templates: site.root, server: site.root };
		const plain = yield* freeStage(site, free, person, { seconds: 600 });
		const told = yield* freeStage(site, { ...free, milestones: [{ title: "an iron sword", needs: "craft it" }] }, person, { seconds: 600 });

		return [plain.task.version, told.task.version];
	}).pipe(Effect.provide(services), Effect.runPromise);

	expect(new Set(versions).size).toBe(2);
});

test("a free play with respawn protection asks the server plugin for it once the run has started, records it as a task rule, and is another task version", async () => {
	const { site, game, services } = rig(NO_BRIDGE);
	const template = { name: "free", task: "free", seed: 1, start: [0, 0] as const, sha256: "a".repeat(64), built_at: "2026-10-28T00:00:00Z", paper: null, scan: {} };

	const observed = await Effect.gen(function* () {
		const person = yield* human(PLAYER, { host: "localhost", port: 25565 });
		const free = { objective: "Make an iron sword.", advancement: undefined, template, templates: site.root, server: site.root };
		const plain = yield* freeStage(site, free, person, { seconds: 600 });
		const protectedStage = yield* freeStage(site, { ...free, respawnProtectionS: 60 }, person, { seconds: 600 });

		yield* plain.started;
		const before = [...game.commands];

		yield* protectedStage.started;

		return { before, after: game.commands.slice(before.length), plain, protectedStage };
	}).pipe(Effect.provide(game.layer), Effect.provide(services), Effect.runPromise);

	expect(observed.before.filter((command) => command.startsWith("lamo respawn"))).toEqual([]);
	expect(observed.after).toContain("lamo respawn protect 60");
	expect(observed.plain.task.rules).toBeUndefined();
	expect(observed.protectedStage.task.rules).toEqual({ respawn_protection_s: 60 });
	expect(observed.protectedStage.task.version).not.toBe(observed.plain.task.version);
});

test("a bench task with respawn protection asks the server plugin for it, and one with 0 is the task version of one without", async () => {
	const { site, game, services } = rig(NO_BRIDGE);
	const template = { name: "T14", task: "T14", seed: 1, start: [0, 0] as const, sha256: "a".repeat(64), built_at: "2026-12-24T00:00:00Z", paper: null, scan: {} };
	const task = taskNamed("T14");

	if (task === undefined) throw new RangeError("no task T14");

	const played = await Effect.gen(function* () {
		const person = yield* human(PLAYER, { host: "localhost", port: 25565 });
		const draw = yield* drawTask(task, 1);

		return yield* Effect.forEach([undefined, 0, 60], (respawnProtectionS) =>
			Effect.gen(function* () {
				const stage = yield* benchStage(site, { task, seed: 1, draw, template, templates: site.root, server: site.root, respawnProtectionS }, person, {});
				const before = game.commands.length;

				yield* stage.started;

				return { task: stage.task, asked: game.commands.slice(before).filter((command) => command.startsWith("lamo respawn")) };
			}),
		);
	}).pipe(Effect.provide(game.layer), Effect.provide(services), Effect.runPromise);

	const [none, zero, sixty] = played;

	expect(played.map((each) => each.asked)).toEqual([[], [], ["lamo respawn protect 60"]]);
	expect(zero?.task).toEqual(none?.task);
	expect(sixty?.task.rules).toEqual({ respawn_protection_s: 60 });
	expect(sixty?.task.version).not.toBe(none?.task.version);
});

test("task-world teardown evacuates players from every paired dimension before unloading", async () => {
	const { site, game, services } = rig(NO_BRIDGE);

	await Effect.runPromise(takeDownTaskWorld(site.places, false).pipe(Effect.provide(game.layer), Effect.provide(services)));
	const unload = game.commands.indexOf("lamo world unload bench_task discard");

	for (const world of ["bench_task", "bench_task_nether", "bench_task_the_end"]) {
		const evacuation = game.commands.findIndex((command) => command.startsWith(`execute in minecraft:${world} positioned`));

		expect(evacuation).toBeGreaterThanOrEqual(0);
		expect(evacuation).toBeLessThan(unload);
	}
});

test("a micro task is restored from its template, builds its draw and milestone objectives, and putting back removes them and unloads the world unsaved", async () => {
	const { site, game, services } = rig(NO_BRIDGE);
	const template = { name: "M3", task: "M3", seed: 1, start: [0, 0] as const, sha256: "a".repeat(64), built_at: "2026-12-05T00:00:00Z", paper: null, scan: {} };
	const task = taskNamed("M3");

	if (task === undefined) throw new RangeError("no task M3");

	const observed = await Effect.gen(function* () {
		const person = yield* human(PLAYER, { host: "localhost", port: 25565 });
		const draw = yield* drawTask(task, 0);
		const stage = yield* benchStage(site, { task, seed: 0, draw, template, templates: site.root, server: site.root }, person, {});

		yield* stage.build([PLAYER], site.root, () => Effect.void);
		const built = [...game.commands];

		for (const [, step] of stage.putBack(PLAYER)) yield* step;

		return { stage, built, putBack: game.commands.slice(built.length) };
	}).pipe(Effect.provide(game.layer), Effect.provide(services), Effect.runPromise);

	expect([observed.stage.seconds, observed.stage.restoration.method]).toEqual([120, "world-template"]);
	expect(observed.built).toContain('execute in minecraft:bench_task positioned 0 0 0 positioned over motion_blocking_no_leaves run summon minecraft:marker ~ ~ ~ {Tags:["bench_surface"]}');
	expect(observed.built).toContain("scoreboard objectives add bench_m3_0 minecraft.used:minecraft.dirt");
	expect(observed.putBack).toContain("scoreboard objectives remove bench_m3_0");
	expect(observed.putBack).toContain("lamo world unload bench_task discard");
});

test("a team's build prepares every player first, then sets the task's world up once and puts each player on the start with the kit and the start as spawnpoint", async () => {
	const { site, game, services } = rig(NO_BRIDGE);
	const template = { name: "T7", task: "T7", seed: 1, start: [0, 0] as const, sha256: "a".repeat(64), built_at: "2026-12-05T00:00:00Z", paper: null, scan: {} };
	const task = taskNamed("T7");
	const players = [PLAYER, "human_u"];

	if (task === undefined) throw new RangeError("no task T7");

	const { draw, built } = await Effect.gen(function* () {
		const person = yield* human(PLAYER, { host: "localhost", port: 25565 });
		const drawn = yield* drawTask(task, 0);
		const stage = yield* benchStage(site, { task, seed: 0, draw: drawn, template, templates: site.root, server: site.root }, person, {});

		yield* stage.build(players, site.root, () => Effect.void);

		return { draw: drawn, built: [...game.commands] };
	}).pipe(Effect.provide(game.layer), Effect.provide(services), Effect.runPromise);

	const summons = built.flatMap((command, index) => (command.includes("summon") ? [index] : []));

	expect(summons).toHaveLength(draw.setup.filter((step) => step.command.includes("summon")).length);
	expect(Math.min(...summons)).toBeGreaterThan(built.findLastIndex((command) => command.startsWith("advancement revoke")));

	for (const player of players) {
		expect(built).toContain(startAt(template.start, player));
		expect(built).toContain(respawnCommand(respawnAt({ x: 0.5, y: 64, z: 0.5, yaw: 0, pitch: 0 }, player, WORLD_KEY)));
		expect(built.filter((command) => command.startsWith(`give ${player} `))).toEqual(task.rules.kit.map((item) => `give ${player} ${item}`));
	}
});

test("a stage at a tick rate sets it once its build is done, and setting 20 again is the first step of putting it back", async () => {
	const { site, game, services } = rig(NO_BRIDGE);
	const template = { name: "M3", task: "M3", seed: 1, start: [0, 0] as const, sha256: "a".repeat(64), built_at: "2026-12-05T00:00:00Z", paper: null, scan: {} };
	const task = taskNamed("M3");

	if (task === undefined) throw new RangeError("no task M3");

	const { setUp, build, putBack } = await Effect.gen(function* () {
		const person = yield* human(PLAYER, { host: "localhost", port: 25565 });
		const bench = yield* benchStage(site, { task, seed: 0, draw: yield* drawTask(task, 0), template, templates: site.root, server: site.root }, person, {});
		const fast = atTickRate({ ...bench, setUp: () => Effect.void, build: () => Effect.void }, 40);

		yield* fast.setUp(site.root);
		const setUpSent = [...game.commands];

		yield* fast.build([PLAYER], site.root, () => Effect.void);
		const built = [...game.commands];

		for (const [, step] of fast.putBack(PLAYER)) yield* step;

		return { setUp: setUpSent, build: built.slice(setUpSent.length), putBack: game.commands.slice(built.length) };
	}).pipe(Effect.provide(game.layer), Effect.provide(services), Effect.runPromise);

	expect(setUp).toEqual([]);
	expect(build).toEqual(["tick rate 40"]);
	expect(putBack[0]).toBe("tick rate 20");
});

/** The commands a bench task's build sent, and the world settings its stage records. */
const built = async (name: string) => {
	const { site, game, services } = rig(NO_BRIDGE);
	const template = { name, task: name, seed: 1, start: [0, 0] as const, sha256: "a".repeat(64), built_at: "2026-12-23T00:00:00Z", paper: null, scan: {} };
	const task = taskNamed(name);

	if (task === undefined) throw new RangeError(`no task ${name}`);

	return Effect.gen(function* () {
		const person = yield* human(PLAYER, { host: "localhost", port: 25565 });
		const stage = yield* benchStage(site, { task, seed: 0, draw: yield* drawTask(task, 0), template, templates: site.root, server: site.root }, person, {});

		yield* stage.build([PLAYER], site.root, () => Effect.void);

		return { settings: stage.restoration.world_settings, sent: [...game.commands] };
	}).pipe(Effect.provide(game.layer), Effect.provide(services), Effect.runPromise);
};

test("T13 sets its rules in the task world alone, as before the long tasks", async () => {
	const { settings, sent } = await built("T13");

	expect(settings).toEqual([
		...rulesCommands({ difficulty: "easy", time: 0, daylight_cycle: true, mobs: true, kit: [], one_life: false }),
		"execute in minecraft:bench_task run gamerule spawn_phantoms false",
	]);
	expect(sent.filter((command) => /bench_task_(nether|the_end)/.test(command))).toEqual([]);
});

test("T15 also sets its difficulty and mob spawning in the task world's Nether and End, and records them", async () => {
	const { settings, sent } = await built("T15");
	const siblings = ["nether", "the_end"].flatMap((world) => [`execute in minecraft:bench_task_${world} run difficulty easy`, `execute in minecraft:bench_task_${world} run gamerule spawn_mobs true`]);

	expect(settings.slice(-4)).toEqual(siblings);
	expect(sent).toEqual(expect.arrayContaining(siblings));
});
