import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Rcon } from "@lamo/tools/rcon";
import { scriptedRcon } from "@lamo/tools/testing/scripted-rcon";
import { Cause, Deferred, Effect, Exit, Layer, Result } from "effect";
import { arenaLock } from "../src/arena-lock.ts";
import { arenaStage } from "../src/arena-stage.ts";
import { human, whitelisted } from "../src/contestant.ts";
import { GameConnection } from "../src/game.ts";
import { retried } from "../src/rate-limit-retries.ts";
import { runTrial, Stop } from "../src/runner.ts";
import { specOf } from "../src/run-spec.ts";
import { drawScene } from "../src/scene-draw.ts";
import { TASKS } from "../src/tasks.ts";
import { PLAYER, rig } from "./runner-rig.ts";

/** Runs `program`, which the first stop signal is sent to `after` it began, and gives it two seconds to end. */
const stopped = <A, E, R>(program: Effect.Effect<A, E, R>, after: `${number} millis`) =>
	Effect.gen(function* () {
		const requested = yield* Deferred.make<void>();

		yield* Effect.forkChild(Effect.delay(Deferred.succeed(requested, undefined), after));

		return yield* Effect.exit(program.pipe(Effect.timeout("2 seconds"), Effect.provideService(Stop, Stop.of({ requested }))));
	});

test("the first stop signal ends a run that waits for the arena, before it sends the server a command or makes its run directory (#325)", async () => {
	const { site, game, services } = rig("http://127.0.0.1:9");
	const spec = Result.getOrThrow(specOf({ set: "lamo_t", play: { kind: "early_game", task: "table", seed: 0 }, human: PLAYER }, "stop-signal.test.ts"));

	const { exit, runId } = await Effect.gen(function* () {
		yield* arenaLock(site.places.arenaLock);
		const person = yield* human(PLAYER, { host: "127.0.0.1", port: 25565 });
		const stage = yield* arenaStage(site, yield* drawScene("early_game", 0), TASKS.table, person, { seconds: 5 });

		return { exit: yield* stopped(runTrial(site, stage, person, spec), "300 millis"), runId: stage.runId };
	}).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise);

	expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
	expect(game.commands).toEqual([]);
	expect(existsSync(join(site.runsDir, runId))).toBe(false);
});

test("the first stop signal ends the wait for a person to join (#325)", async () => {
	const { site, services } = rig("http://127.0.0.1:9");
	const empty = scriptedRcon((command) => (command.startsWith("whitelist list") ? `There are 1 whitelisted players: ${PLAYER}` : "Test failed"));
	const spec = Result.getOrThrow(specOf({ set: "lamo_t", play: { kind: "early_game", task: "table", seed: 0 }, human: PLAYER }, "stop-signal.test.ts"));

	const exit = await Effect.gen(function* () {
		const person = yield* human(PLAYER, { host: "127.0.0.1", port: 25565 });
		const stage = yield* arenaStage(site, yield* drawScene("early_game", 0), TASKS.table, person, { seconds: 5 });

		return yield* stopped(runTrial(site, stage, person, spec), "300 millis");
	}).pipe(Effect.scoped, Effect.provideService(GameConnection, GameConnection.of({ rcon: empty.layer })), Effect.provide(services), Effect.runPromise);

	expect(empty.commands.some((command) => command.startsWith("execute if entity"))).toBe(true);
	expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
});

test("a name whose whitelist add is stopped before the server answers comes off the whitelist again (#325)", async () => {
	const commands: Array<string> = [];

	const rcon = Layer.succeed(
		Rcon,
		Rcon.of({
			command: (text) => {
				commands.push(text);

				return text.startsWith("whitelist add") ? Effect.never : Effect.succeed("There are no whitelisted players");
			},
		}),
	);

	await whitelisted([PLAYER]).pipe(
		Effect.scoped,
		Effect.timeout("100 millis"),
		Effect.exit,
		Effect.provide(rcon),
		Effect.provideService(GameConnection, GameConnection.of({ rcon })),
		Effect.runPromise,
	);

	expect(commands).toEqual(["whitelist list", `whitelist add ${PLAYER}`, `whitelist remove ${PLAYER}`]);
});

test("the first stop signal ends the wait between rate-limited attempts and answers the last attempt, and one that came during an attempt starts no other (#325)", async () => {
	for (const attemptMs of [0, 400]) {
		let attempts = 0;

		const once = Effect.delay(
			Effect.sync(() => ({ status: "rate-limited", run_dir: `run-${++attempts}` })),
			attemptMs,
		);

		const exit = await Effect.runPromise(stopped(retried(once, 3), "200 millis"));

		expect(exit).toEqual(Exit.succeed({ status: "rate-limited", run_dir: "run-1" }));
		expect(attempts).toBe(1);
	}
});
