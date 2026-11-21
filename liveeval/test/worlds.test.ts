import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, Exit } from "effect";
import { scriptedRcon } from "@lamo/tools/testing/scripted-rcon";
import { treeSha256, loadTemplate, reset, saveTemplate, seedOf, TASK_DIMENSIONS, type Template } from "../src/worlds.ts";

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

		expect(game.commands[0]).toBe("save-all flush");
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
