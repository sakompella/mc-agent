import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Bridge } from "@lamo/tools/bridge";
import { Remote } from "@lamo/tools/remote";
import { fixtureSet } from "@lamo/tools/testing/fixture-set";
import { scriptedRcon } from "@lamo/tools/testing/scripted-rcon";
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { GameConnection } from "../src/game.ts";
import type { Site } from "../src/stage.ts";
import { Telemetry } from "../src/telemetry.ts";
import { TestBots } from "../src/test-bots.ts";
import { placesOf } from "../src/world-backup.ts";

/** A site for a run on a fake server, with the services a run uses: the tests of the runner and the stages share it. */

export const PLAYER = "human_t";

/**
 * A server that has the player on it, carrying nothing, and takes every command; `refuse` names commands it answers with an error. Its telemetry plugin dropped
 * `dropped` events of the run it stops.
 */
export const fakeGame = (refuse: (command: string) => boolean = () => false, dropped = 0) => {
	const game = scriptedRcon((command) => {
		if (refuse(command)) return "That position is not loaded";

		if (command.includes("forceload add")) return "Marked chunk as force loaded";

		if (command.includes(" if loaded ")) return "Test passed";

		// The bedrock round the arena's backup.
		if (command.startsWith("execute if block ")) return "Test passed";

		if (command.startsWith("clone ")) return "Successfully cloned 10 block(s)";

		if (command.startsWith("fill ")) return "Successfully filled 10 block(s)";

		if (command.includes("spawnpoint")) return "Set spawn point to 0, 64, 0";

		if (/^data get entity \S+ respawn\./.test(command)) return "Found no elements matching respawn";

		if (/^data get entity \S+ Pos$/.test(command)) return `${PLAYER} has the following entity data: [0.5d, 64.0d, 0.5d]`;

		if (/^data get entity \S+ Fire$/.test(command)) return `${PLAYER} has the following entity data: -20s`;

		if (/^clear \S+ \S+ 0$/.test(command)) return `No items were found on player ${PLAYER}`;

		if (command.startsWith("execute if entity @a[name=") && command.includes("advancements")) return "Test failed";

		if (command.startsWith("execute if entity @a[name=")) return "Test passed";

		if (command.startsWith("whitelist list")) return `There are 1 whitelisted players: ${PLAYER}`;

		if (command.startsWith("scoreboard players get")) return `${PLAYER} has 2 [deaths]`;

		if (command === "lamo run status") return JSON.stringify({ ok: true, active: false, server_ms: Date.now() });

		if (command === "lamo run stop") return JSON.stringify({ ok: true, dropped, io_errors: 0 });

		if (command.startsWith("lamo ")) return JSON.stringify({ ok: true });

		return "";
	});

	return game;
};

/** What the fake server's telemetry file holds. */
export const TELEMETRY = '{"type":"run_start"}\n{"type":"run_stop","reason":"stop"}\n';

/**
 * A site in a new directory on set `lamo_t`, whose bridge is at `bridgeUrl`, and a fake server that refuses what `refuse` names, whose telemetry answers after
 * `telemetryMs` and dropped `dropped` events.
 */
export const rig = (bridgeUrl: string, refuse?: (command: string) => boolean, telemetryMs = 0, dropped = 0) => {
	const root = mkdtempSync(join(tmpdir(), "liveeval-runner-"));
	const tokenFile = join(root, "bridge.token");

	writeFileSync(tokenFile, "token");
	const set = fixtureSet({ name: "lamo_t", player: "lamo_t", bridgeUrl, bridgeTokenFile: tokenFile });
	const site: Site = { root, set, places: placesOf(root, set), runsDir: join(root, "logs", "runs"), stamp: Effect.succeed("20261027-120000-lamo_t") };
	const game = fakeGame(refuse, dropped);

	const services = Layer.mergeAll(
		Layer.succeed(GameConnection, GameConnection.of({ rcon: game.layer })),
		Layer.succeed(Telemetry, Telemetry.of({ events: () => Effect.as(Effect.sleep(telemetryMs), TELEMETRY) })),
		Layer.succeed(TestBots, TestBots.of({ start: () => Effect.die("this test runs no bots") })),
		Bridge.layer(set).pipe(Layer.provide(FetchHttpClient.layer)),
		Remote.layer(set),
	).pipe(Layer.provideMerge(BunServices.layer));

	return { site, game, services };
};
