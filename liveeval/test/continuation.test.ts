import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { fixtureSet } from "@lamo/tools/testing/fixture-set";
import { scriptedRcon } from "@lamo/tools/testing/scripted-rcon";
import { Effect, Layer, Result } from "effect";
import { continuationOf } from "../src/continuation.ts";
import { human } from "../src/contestant.ts";
import { freeStage } from "../src/bench-stage.ts";
import type { Site } from "../src/stage.ts";
import { encodeSpec, specOf } from "../src/run-spec.ts";
import { Telemetry } from "../src/telemetry.ts";
import { TestBots } from "../src/test-bots.ts";
import { placesOf } from "../src/world-backup.ts";

const PLAYER = "human_t";

const SPEC = Result.getOrThrow(
	specOf(
		{
			label: "test",
			set: "lamo_t",
			play: { kind: "free", objective: "Make an iron sword.", template: "free" },
			seconds: 3600,
			agent: { spend_cap_usd: 10, ai_config: { aliases: { main: { route: "anthropic", model: "claude-sonnet-5-5", effort: "high" } }, spendUsd: 20 } },
		},
		"continuation.test.ts",
	),
);

const ENTITY = new Map([
	["Pos", "[1.5d, 64.0d, 2.5d]"],
	["Rotation", "[90.0f, 0.0f]"],
	["Dimension", '"minecraft:bench_task"'],
	["XpLevel", "3"],
	["XpP", "0.5f"],
	["Inventory", '[{Slot: 0b, count: 5, id: "minecraft:oak_log"}]'],
]);

/** A server with the player in the task world, carrying five logs, that takes every command. */
const game = scriptedRcon((command) => {
	const data = /^data get entity \S+ ([\w.]+)$/.exec(command)?.[1];

	if (data !== undefined) {
		const value = ENTITY.get(data);

		return value === undefined ? `Found no elements matching ${data}` : `${PLAYER} has the following entity data: ${value}`;
	}

	if (/^clear \S+ \S+ 0$/.test(command)) return `No items were found on player ${PLAYER}`;

	if (command.includes("forceload add")) return "Marked chunk as force loaded";

	if (command.includes(" if loaded ")) return "Test passed";

	if (command.includes("spawnpoint")) return "Set spawn point to 0, 64, 0";

	if (command.startsWith("execute if entity @a[name=")) return "Test failed";

	if (command.startsWith("lamo ")) return JSON.stringify({ ok: true });

	return "";
});

const write = (path: string, text: string) => {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, text);
};

test("a stopped free play run keeps its world, player, play time and spend, and the next segment starts from them", async () => {
	const root = mkdtempSync(join(tmpdir(), "liveeval-continue-"));
	const server = join(root, "server");
	const agentRuns = join(root, "programming-runs");
	const set = fixtureSet({ name: "lamo_t", player: "lamo_t" });
	const site: Site = { root, set, places: placesOf(root, set), runsDir: join(root, "runs"), stamp: Effect.succeed("20261106-120000-lamo_t") };
	const template = { name: "free", task: "free", seed: 1, start: [0, 0] as const, sha256: "a".repeat(64), built_at: "2026-11-06T00:00:00Z", paper: null, scan: {} };
	const free = { objective: SPEC.play.kind === "free" ? SPEC.play.objective : "", advancement: undefined, template, templates: root, server };
	const world = join(server, "bench_task", "region", "r.0.0.mca");

	write(world, "terrain the agent changed");

	const observed = await Effect.gen(function* () {
		const person = yield* human(PLAYER, { host: "localhost", port: 25565 });
		const first = yield* freeStage(site, free, person, { seconds: 3600 });
		const firstDir = join(site.runsDir, first.runId);

		write(join(firstDir, "spec.json"), JSON.stringify(encodeSpec(SPEC)));
		yield* first.checkpoint?.(PLAYER, firstDir, "stopped", 600) ?? Effect.void;
		write(
			join(agentRuns, first.runId, "control", "trace.jsonl"),
			`${JSON.stringify({ run: "x", execution: null, span: "t1", parent: null, kind: "turn", name: "main", start: "2026-11-06T12:00:00Z", end: "2026-11-06T12:00:01Z", status: "ok", attrs: { cost: 1.25 } })}\n`,
		);
		const continueFile = join(root, "continue.json");

		write(continueFile, JSON.stringify({ continue: relative(root, firstDir) }));
		const continued = yield* continuationOf(continueFile, agentRuns);

		if (continued === undefined) throw new Error("the continue spec was not read as one");
		const second = yield* freeStage(site, free, person, { seconds: 3600, continued });
		const secondDir = join(site.runsDir, second.runId);

		write(world, "terrain from the template");
		yield* second.setUp(secondDir);
		const before = game.commands.length;

		yield* second.build(PLAYER, secondDir, () => Effect.void);
		yield* second.started;
		const built = game.commands.slice(before);

		write(join(secondDir, "spec.json"), JSON.stringify(encodeSpec(SPEC)));
		yield* second.checkpoint?.(PLAYER, secondDir, "rate-limited", 100) ?? Effect.void;
		write(join(continueFile), JSON.stringify({ continue: relative(root, secondDir) }));
		const third = yield* continuationOf(continueFile, agentRuns);

		return { first, continued, second, built, third, restored: readFileSync(world, "utf8") };
	}).pipe(
		Effect.provide(
			Layer.mergeAll(
				game.layer,
				Layer.succeed(Telemetry, Telemetry.of({ events: () => Effect.succeed("") })),
				Layer.succeed(TestBots, TestBots.of({ start: () => Effect.die("this test runs no bots") })),
				BunServices.layer,
			),
		),
		Effect.runPromise,
	);

	const { first, continued, second, built, third } = observed;

	expect(continued.segment).toEqual({ index: 1, first: first.runId, previous: first.runId });
	expect(continued.checkpoint.played_s).toBe(600);
	expect(continued.spentUsd).toBe(1.25);
	expect(continued.agentRun).toBe(join(agentRuns, first.runId));
	expect(second.runId).toBe(`${first.runId}-c1`);
	expect(second.seconds).toBe(3000);
	expect(second.task.version).toBe(first.task.version);
	expect(observed.restored).toBe("terrain the agent changed");
	expect(built).toContain(`execute in minecraft:bench_task run tp ${PLAYER} 1.5 64 2.5 90 0`);
	expect(built).toContain(`item replace entity ${PLAYER} hotbar.0 with minecraft:oak_log 5`);
	expect(built.some((command) => command.startsWith("execute in minecraft:bench_task run time set"))).toBe(false);
	expect(third?.segment).toEqual({ index: 2, first: first.runId, previous: second.runId });
	expect(third?.checkpoint.played_s).toBe(700);
	expect(third?.checkpoint.why).toBe("rate-limited");
});

test("an ordinary spec is not a continuation", async () => {
	const root = mkdtempSync(join(tmpdir(), "liveeval-continue-"));
	const file = join(root, "spec.json");

	writeFileSync(file, JSON.stringify(encodeSpec(SPEC)));

	expect(await Effect.runPromise(continuationOf(file, root).pipe(Effect.provide(BunServices.layer)))).toBeUndefined();
});
