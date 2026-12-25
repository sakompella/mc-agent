import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { BunServices } from "@effect/platform-bun";
import { human } from "@lamo/liveeval/contestant";
import { GameConnection } from "@lamo/liveeval/game";
import { placesOf } from "@lamo/liveeval/world-backup";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { Bridge } from "../src/bridge.ts";
import { moving, type Row, summarize, windows } from "../src/plugin-overhead.ts";
import { Remote } from "../src/remote.ts";
import { fixtureSet } from "../src/testing/fixture-set.ts";
import { scriptedRcon } from "../src/testing/scripted-rcon.ts";

const tick = (mean: number): string => `Target tick rate: 20.0 per second.\nAverage time per tick: ${mean}ms (Target: 50.0ms)\nPercentiles - P50: 2ms P95: 4ms P99: 6ms, sample: 100`;

const server = '{"ok":true,"active":false,"server_ms":1000}';

test("the difference of the blocks is what recording costs, whatever the tick time and how many blocks", () => {
	hegel.test((tc) => {
		const pairs = tc.draw(gs.integers({ minValue: 2, maxValue: 6 }));
		const offs = tc.draw(gs.arrays(gs.floats({ minValue: 1, maxValue: 40, allowNan: false }), { minSize: pairs, maxSize: pairs }));
		const noise = tc.draw(gs.arrays(gs.floats({ minValue: -0.5, maxValue: 0.5, allowNan: false }), { minSize: pairs, maxSize: pairs }));
		const cost = tc.draw(gs.floats({ minValue: 0, maxValue: 5, allowNan: false }));

		const blocks = (extra: number): ReadonlyArray<Row> =>
			offs.flatMap((off, at) => {
				const [on, base] = [off + (noise[at] ?? 0) + extra, off];
				const row = (state: Row["state"], mean: number): Row => ({ state, mean, p50: 1, p95: 2, p99: 3 });

				return [row("on", on), row("on", on), row("off", base), row("off", base)];
			});

		const base = summarize(blocks(0));
		const costly = summarize(blocks(cost));

		expect(costly.on.windows).toBe(2 * pairs);
		expect(costly.off).toEqual(base.off);
		expect(Math.abs(costly.on_minus_off_mean_ms - (base.on_minus_off_mean_ms + cost))).toBeLessThanOrEqual(0.002);
		expect(Math.abs((costly.stderr_ms ?? 0) - (base.stderr_ms ?? 0))).toBeLessThanOrEqual(0.002);
	});

	expect(
		summarize([
			{ state: "on", mean: 3, p50: 1, p95: 2, p99: 3 },
			{ state: "on", mean: 3, p50: 1, p95: 2, p99: 3 },
			{ state: "off", mean: 2, p50: 1, p95: 2, p99: 3 },
			{ state: "off", mean: 2, p50: 1, p95: 2, p99: 3 },
		]),
	).toMatchObject({ on_minus_off_mean_ms: 1, stderr_ms: null });
});

test("the recording is on for two windows, then off for two, and is stopped at the end if it is on", async () => {
	const rcon = scriptedRcon((command) => (command.startsWith("lamo ") ? server : tick(2)));

	const rows = await Effect.runPromise(
		Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(windows(30, Effect.succeed(false)));

			yield* TestClock.adjust("30 seconds");

			return yield* Fiber.join(fiber);
		}).pipe(Effect.provide(rcon.layer), Effect.provide(TestClock.layer()), Effect.scoped),
	);

	expect(rows.map((row) => row.state)).toEqual(["on", "on", "off", "off", "on", "on"]);
	expect(rcon.commands.filter((command) => command.startsWith("lamo run start")).map((command) => command.split(" ")[3]?.split("-")[2])).toEqual(["0", "4"]);
	expect(rcon.commands.filter((command) => command === "lamo run stop")).toHaveLength(2);
	expect(rcon.commands.at(-1)).toBe("lamo run stop");
	expect(rcon.commands.indexOf("lamo run stop")).toBeLessThan(rcon.commands.lastIndexOf("lamo run start ab-0-4"));
});

test("an agent that ended stops the windows, and the arena is put back after it", async () => {
	const root = mkdtempSync(join(tmpdir(), "plugin-overhead-"));
	const set = fixtureSet({ player: "lamo" });
	const places = placesOf(root, { name: "lamo", serverHost: "127.0.0.1", serverPort: 25565 });

	const game = scriptedRcon((command) => {
		if (command.startsWith("lamo ")) return server;

		if (command === "tick query") return tick(2);

		if (command.startsWith("execute if entity")) return "Test failed";

		if (command.startsWith("execute if block")) return "Test passed";

		if (command.startsWith("clone")) return "Successfully cloned 5 blocks";

		if (command.startsWith("fill")) return "Successfully filled 5 blocks";

		if (command.startsWith("clear") && command.endsWith(" 0")) return "No items were found on player human_a";

		if (command.includes("respawn.")) return "Found no elements matching respawn";

		return command.startsWith("spawnpoint") ? "Set spawn point to 1, 2, 3" : "";
	});

	const contestant = await Effect.runPromise(human("human_a", { host: "127.0.0.1", port: 25565 }));

	const stubs = Layer.mergeAll(
		Layer.succeed(Bridge, Bridge.of({ health: Effect.die("unused"), frame: () => Effect.die("unused"), call: () => Effect.die("unused") })),
		Layer.succeed(Remote, Remote.of({ run: () => Effect.die("unused"), read: () => Effect.die("unused") })),
		Layer.succeed(GameConnection, GameConnection.of({ rcon: game.layer })),
	);

	const rows = await Effect.runPromise(
		moving(1, { root, set, places, runsDir: join(root, "runs"), stamp: Effect.succeed("20261027-120000") }, { ...contestant, ended: Effect.succeed(true) }).pipe(
			Effect.provide(game.layer),
			Effect.provide(stubs),
			Effect.provide(BunServices.layer),
		),
	);

	expect(rows).toEqual([]);
	const commands = game.commands;

	expect(commands.findIndex((command) => command.startsWith("clone "))).toBeGreaterThan(-1);
	expect(commands.filter((command) => command.startsWith("clone ")).length).toBeGreaterThan(1);
	expect(commands.some((command) => command.startsWith("tp lamo 900.5 77 101.5"))).toBe(true);
	expect(commands.some((command) => command.startsWith("lamo run start"))).toBe(false);
});
