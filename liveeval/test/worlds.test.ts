import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, Exit, FileSystem, Layer } from "effect";
import type { Rcon } from "@lamo/tools/rcon";
import { scriptedRcon } from "@lamo/tools/testing/scripted-rcon";
import { copyTaskWorld, treeSha256, loadTemplate, reset, saveTemplate, seedOf, TASK_DIMENSIONS, type Template } from "../src/worlds.ts";

const FROM: Template = { name: "base", task: "T13", seed: 7, start: [16, 720], sha256: "old", built_at: "then", paper: null, scan: {} };

const word = gs.integers({ minValue: 0, maxValue: 2 ** 32 - 1 });

test("a new template's seed is a safe integer whatever the random words, and both signs come up", () => {
	hegel.test((tc) => {
		const seed = seedOf(tc.draw(word), tc.draw(word));

		expect(Number.isSafeInteger(seed)).toBe(true);
	});
	expect(seedOf(2 ** 32 - 1, 2 ** 32 - 1)).toBe(-(2 ** 53 - 1));
	expect(seedOf(2 ** 31 - 1, 2 ** 32 - 1)).toBe(2 ** 53 - 1);
});

test("a template Python made with a 64-bit seed loads with the seed exact", async () => {
	const root = mkdtempSync(join(tmpdir(), "liveeval-templates-"));

	mkdirSync(join(root, "T9a"));
	writeFileSync(
		join(root, "T9a", "template.json"),
		'{"name": "T9a", "task": "T9a", "seed": -1756751152973089394, "start": [16, 0], "sha256": "6f27", "built_at": "2026-10-26T04:50:24.929Z", "paper": null, "scan": {"bell": 174}}',
	);
	const template = await Effect.runPromise(loadTemplate("T9a", root).pipe(Effect.provide(BunServices.layer)));

	expect(template.seed).toBe(-1756751152973089394n);
});

test("reset restores the overworld, removes stale sibling dimensions and refuses changed templates before touching the server", async () => {
	const root = mkdtempSync(join(tmpdir(), "liveeval-trio-"));
	const templates = join(root, "templates");
	const saved = join(templates, "paired");
	const server = join(root, "server");
	const game = scriptedRcon(() => JSON.stringify({ ok: true }));

	const run = <A, E>(effect: Effect.Effect<A, E, import("effect").FileSystem.FileSystem | import("@lamo/tools/rcon").Rcon>) =>
		Effect.runPromise(effect.pipe(Effect.provide(game.layer), Effect.provide(BunServices.layer)));

	try {
		mkdirSync(join(saved, "world", "region"), { recursive: true });
		writeFileSync(join(saved, "world", "level.dat"), "world");
		writeFileSync(join(saved, "world", "region", "r.0.0.mca"), "saved terrain");

		for (const world of TASK_DIMENSIONS) {
			mkdirSync(join(server, world), { recursive: true });
			writeFileSync(join(server, world, "stale"), "old run");
		}

		const sha256 = await run(treeSha256(join(saved, "world")));
		const template: Template = { name: "paired", task: "T1", seed: 42, start: [0, 0], sha256, built_at: "now", paper: null, scan: {} };

		await run(reset(template, templates, server));
		expect(readFileSync(join(server, "bench_task", "level.dat"), "utf8")).toBe("world");
		expect(existsSync(join(server, "bench_task", "stale"))).toBe(false);
		expect(existsSync(join(server, "bench_task_nether"))).toBe(false);
		expect(existsSync(join(server, "bench_task_the_end"))).toBe(false);

		const before = game.commands.length;
		writeFileSync(join(saved, "world", "level.dat"), "changed overworld");
		const failed = await run(Effect.exit(reset(template, templates, server)));

		expect(Exit.isFailure(failed)).toBe(true);
		expect(game.commands.length).toBe(before);
		expect(await run(treeSha256(join(saved, "world")))).not.toBe(sha256);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a saved world is a template that loads and resets, its 64-bit seed exact, after the server flushed it", async () => {
	const root = mkdtempSync(join(tmpdir(), "liveeval-save-"));
	const templates = join(root, "templates");
	const server = join(root, "server");
	const game = scriptedRcon((command) => (command.startsWith("save-all") ? "Saved the game" : JSON.stringify({ ok: true })));

	const run = <A, E>(effect: Effect.Effect<A, E, import("effect").FileSystem.FileSystem | import("@lamo/tools/rcon").Rcon>) =>
		Effect.runPromise(effect.pipe(Effect.provide(game.layer), Effect.provide(BunServices.layer)));

	try {
		mkdirSync(join(server, "bench_task", "region"), { recursive: true });
		writeFileSync(join(server, "bench_task", "level.dat"), "played world");
		writeFileSync(join(server, "bench_task", "session.lock"), "lock");
		const from: Template = { name: "base", task: "T13", seed: -1756751152973089394n, start: [16, 720], sha256: "old", built_at: "then", paper: null, scan: {} };

		const saved = await run(saveTemplate(from, "swarm-world", templates, server, "now"));

		expect(saved.start).toEqual([16, 720]);
		expect(readFileSync(join(templates, "swarm-world", "template.json"), "utf8")).toContain('"seed": -1756751152973089394,');
		const loaded = await run(loadTemplate("swarm-world", templates));

		expect(loaded.seed).toBe(-1756751152973089394n);
		expect(loaded.sha256).toBe(await run(treeSha256(join(templates, "swarm-world", "world"))));
		await run(reset(loaded, templates, join(root, "other-server")));
		expect(readFileSync(join(root, "other-server", "bench_task", "level.dat"), "utf8")).toBe("played world");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

/**
 * A server whose saving `save-off` and `save-on` switch, as a test layer: while it saves, it rewrites a region file of the task world as it is copied, so a copy then
 * reads it half-written. `copyFails` makes every copy fail.
 */
const ticking = (server: string, copyFails = false) => {
	let saving = true;

	const game = scriptedRcon((command) => {
		if (command === "save-off") saving = false;

		if (command === "save-on") saving = true;

		return command.startsWith("save-") ? "Saved the game" : JSON.stringify({ ok: true });
	});

	const files = Layer.effect(
		FileSystem.FileSystem,
		Effect.map(FileSystem.FileSystem, (fs) => ({
			...fs,
			copyFile: (from: string, to: string) => {
				if (copyFails) return Effect.die(new Error("disk full"));

				if (saving && from.endsWith(".mca")) writeFileSync(from, "half-written");

				return fs.copyFile(from, to);
			},
		})),
	).pipe(Layer.provide(BunServices.layer));

	const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Rcon>) => Effect.runPromiseExit(effect.pipe(Effect.provide(game.layer), Effect.provide(files)));

	mkdirSync(join(server, "bench_task", "region"), { recursive: true });
	writeFileSync(join(server, "bench_task", "region", "r.0.0.mca"), "terrain");

	return { run, saving: () => saving, commands: game.commands };
};

test("a world saved as a template is copied while the server does not save, so no region file in it is half-written, and saving is back on after (#336)", async () => {
	const root = mkdtempSync(join(tmpdir(), "liveeval-save-off-"));
	const server = ticking(join(root, "server"));

	try {
		expect(Exit.isSuccess(await server.run(saveTemplate(FROM, "kept", join(root, "templates"), join(root, "server"), "now")))).toBe(true);
		expect(readFileSync(join(root, "templates", "kept", "world", "region", "r.0.0.mca"), "utf8")).toBe("terrain");
		expect(server.saving()).toBe(true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a template save whose copy fails turns saving back on and leaves the template of that name as it was (#336)", async () => {
	const root = mkdtempSync(join(tmpdir(), "liveeval-save-fails-"));
	const templates = join(root, "templates");
	const earlier = join(templates, "kept", "world");
	const server = ticking(join(root, "server"), true);

	try {
		mkdirSync(earlier, { recursive: true });
		writeFileSync(join(earlier, "level.dat"), "earlier");

		expect(Exit.isFailure(await server.run(saveTemplate(FROM, "kept", templates, join(root, "server"), "now")))).toBe(true);
		expect(server.saving()).toBe(true);
		expect(readFileSync(join(earlier, "level.dat"), "utf8")).toBe("earlier");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a free play checkpoint copies the task world while the server does not save, and saving is back on after, also when the copy fails (#336)", async () => {
	const root = mkdtempSync(join(tmpdir(), "liveeval-checkpoint-"));
	const server = ticking(join(root, "server"));
	const failing = ticking(join(root, "failing"), true);

	try {
		expect(Exit.isSuccess(await server.run(copyTaskWorld(join(root, "server"), join(root, "checkpoint"))))).toBe(true);
		expect(readFileSync(join(root, "checkpoint", "bench_task", "region", "r.0.0.mca"), "utf8")).toBe("terrain");
		expect(server.commands).toEqual(["save-off", "save-all flush", "save-on"]);

		expect(Exit.isFailure(await failing.run(copyTaskWorld(join(root, "failing"), join(root, "checkpoint"))))).toBe(true);
		expect(failing.commands).toEqual(["save-off", "save-all flush", "save-on"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
