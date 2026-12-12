import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { BunServices } from "@effect/platform-bun";
import { fixtureSet } from "@lamo/tools/testing/fixture-set";
import { scriptedRcon } from "@lamo/tools/testing/scripted-rcon";
import { Effect, Layer } from "effect";
import { at } from "../src/bench-tasks.ts";
import { human } from "../src/contestant.ts";
import { freeStage } from "../src/bench-stage.ts";
import type { Site } from "../src/stage.ts";
import { Telemetry } from "../src/telemetry.ts";
import { TestBots } from "../src/test-bots.ts";
import { placesOf } from "../src/world-backup.ts";

const PLAYER = "human_t";

type Vec = readonly [number, number, number];

/** The first free block over each column, and the solid blocks, keyed `x y z`. */
interface World {
	readonly surface: (x: number, z: number) => number;
	readonly solid: ReadonlySet<string>;
}

/**
 * One coordinate as the server's `Vec3Argument` reads it: `~d` is the source's plus d, and an absolute X or Z written without a decimal point
 * names a block, so it means the block's middle.
 */
const coordinate = (token: string, source: number, centred: boolean): number => {
	if (token.startsWith("~")) return source + Number(token.slice(1));

	return Number(token) + (centred && !token.includes(".") ? 0.5 : 0);
};

const vec3 = ([x = "", y = "", z = ""]: ReadonlyArray<string>, [sx, sy, sz]: Vec): Vec => [coordinate(x, sx, true), coordinate(y, sy, false), coordinate(z, sz, true)];

/** Where the player stands, and the block its spawnpoint names once set. */
interface Player {
	position: Vec;
	spawnpoint: Vec | undefined;
}

const decimal = (n: number) => (Number.isInteger(n) ? n.toFixed(1) : String(n));

/** A server that runs `execute in/positioned/run`, `tp` and `spawnpoint` over `world` as the game does, and takes every other command. */
const server = (world: World) => {
	const state: Player = { position: [0, 0, 0], spawnpoint: undefined };

	const run = (tokens: ReadonlyArray<string>, source: Vec): string => {
		const [name, ...rest] = tokens;

		if (name === "execute") return execute(rest, source);

		if (name === "tp" && rest.length >= 4) {
			state.position = vec3(rest.slice(1, 4), source);

			return `Teleported ${rest[0]} to ${state.position.join(", ")}`;
		}

		if (name === "spawnpoint") {
			const [x = 0, y = 0, z = 0] = rest.slice(1, 4).map(Number);

			state.spawnpoint = [x, y, z];

			return `Set spawn point to ${x}, ${y}, ${z}`;
		}

		return "";
	};

	const execute = (tokens: ReadonlyArray<string>, source: Vec): string => {
		const [step, ...rest] = tokens;

		if (step === "in") return execute(rest.slice(1), source);

		if (step === "positioned" && rest[0] === "over") return execute(rest.slice(2), [source[0], world.surface(Math.floor(source[0]), Math.floor(source[2])), source[2]]);

		if (step === "positioned") return execute(rest.slice(3), vec3(rest, source));

		if (step === "run") return run(rest, source);

		throw new Error(`the fake server does not run execute ${tokens.join(" ")}`);
	};

	const reply = (command: string): string => {
		if (/^data get entity \S+ Pos$/.test(command)) return `${PLAYER} has the following entity data: [${state.position.map((n) => `${decimal(n)}d`).join(", ")}]`;

		if (/^data get entity \S+ /.test(command)) return "Found no elements matching respawn";

		if (/^clear \S+ \S+ 0$/.test(command)) return `No items were found on player ${PLAYER}`;

		if (command.includes("forceload add")) return "Marked chunk as force loaded";

		if (command.includes(" if loaded ")) return "Test passed";

		if (command.startsWith("execute if entity @a[name=")) return "Test failed";

		if (command.startsWith("lamo ")) return JSON.stringify({ ok: true });

		return run(command.split(" "), [0, 0, 0]);
	};

	return { game: scriptedRcon(reply), reply, state };
};

/** Solid blocks a standing player at `position`, 0.6 wide and 1.8 tall, is inside of. */
const inside = (world: World, [x, y, z]: Vec): Array<string> =>
	[...world.solid].filter((key) => {
		const [bx = 0, by = 0, bz = 0] = key.split(" ").map(Number);

		return x - 0.3 < bx + 1 && x + 0.3 > bx && y < by + 1 && y + 1.8 > by && z - 0.3 < bz + 1 && z + 0.3 > bz;
	});

/** Where a fresh free play run on a template starting at `start` puts the player, and the spawnpoint it sets. */
const started = (start: readonly [number, number], world: World) => {
	const root = mkdtempSync(join(tmpdir(), "liveeval-start-"));
	const set = fixtureSet({ name: "lamo_t", player: "lamo_t" });
	const site: Site = { root, set, places: placesOf(root, set), runsDir: join(root, "runs"), stamp: Effect.succeed("20261115-120000-lamo_t") };
	const template = { name: "free", task: "free", seed: 1, start, sha256: "a".repeat(64), built_at: "2026-11-15T00:00:00Z", paper: null, scan: {} };
	const free = { objective: "Make an iron sword.", advancement: undefined, template, templates: root, server: root };
	const { game, state } = server(world);

	return Effect.gen(function* () {
		const stage = yield* freeStage(site, free, yield* human(PLAYER, { host: "localhost", port: 25565 }), { seconds: 600 });

		yield* stage.build([PLAYER], root, () => Effect.void);

		return state;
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
};

/** t13-w1 round its start column 0 720: ground at 71, and oak leaves at 0 72 721, over the corner the player once started on (#247). */
const T13_W1: World = { surface: () => 71, solid: new Set(["0 72 721"]) };

test("on t13-w1 the player starts in the middle of the start column, clear of the leaves the old corner start put it inside (#247)", async () => {
	const old = server(T13_W1);

	old.reply(at(0, 720, `tp ${PLAYER} ~0.5 ~ ~0.5 0 0`));
	expect(old.state.position).toEqual([1, 71, 721]);
	expect(inside(T13_W1, old.state.position)).toEqual(["0 72 721"]);

	const { position, spawnpoint } = await started([0, 720], T13_W1);

	expect(position).toEqual([0.5, 71, 720.5]);
	expect(inside(T13_W1, position)).toEqual([]);
	expect(spawnpoint).toEqual([0, 71, 720]);
});

const coordinateOf = gs.integers({ minValue: -29_999_000, maxValue: 29_999_000 });

test("whatever the start column and its height, the player starts in its middle on top, clear of every block round it, and respawns in it", () =>
	hegel.testAsync(async (tc) => {
		const x = tc.draw(coordinateOf);
		const z = tc.draw(coordinateOf);
		const y = tc.draw(gs.integers({ minValue: -63, maxValue: 318 }));

		const around = [-1, 0, 1].flatMap((dx) =>
			[-1, 0, 1].flatMap((dz) => (dx === 0 && dz === 0 ? [`${x} ${y - 1} ${z}`, `${x} ${y + 2} ${z}`] : [`${x + dx} ${y} ${z + dz}`, `${x + dx} ${y + 1} ${z + dz}`])),
		);

		const world: World = { surface: (cx, cz) => (cx === x && cz === z ? y : y + 2), solid: new Set(around) };
		const { position, spawnpoint } = await started([x, z], world);

		expect(position).toEqual([x + 0.5, y, z + 0.5]);
		expect(inside(world, position)).toEqual([]);
		expect(spawnpoint).toEqual([x, y, z]);
	}));
