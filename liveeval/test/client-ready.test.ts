import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Bridge } from "@lamo/tools/bridge";
import { Remote } from "@lamo/tools/remote";
import { type Ages, fakeMod } from "@lamo/tools/testing/fake-control";
import { fixtureSet } from "@lamo/tools/testing/fixture-set";
import { scriptedRcon } from "@lamo/tools/testing/scripted-rcon";
import { Cause, Effect, Exit, Layer, Scope } from "effect";
import { FetchHttpClient } from "effect/http";
import { ClientNotReady, type ProbeOptions, readyProbe } from "../src/client-ready.ts";
import type { Needs } from "../src/contestant.ts";
import { GameConnection } from "../src/game.ts";

const modScope = Effect.runSync(Scope.make());

const mod = await Effect.runPromise(fakeMod().pipe(Scope.provide(modScope)));

afterAll(() => Effect.runPromise(Scope.close(modScope, Exit.void)));

const tokenFile = join(mkdtempSync(join(tmpdir(), "client-ready-")), "bridge.token");

writeFileSync(tokenFile, "token");

const set = fixtureSet({ name: "lamo_t", player: "lamo_p", bridgeUrl: mod.url, bridgeTokenFile: tokenFile });

const HEALTHY: Ages = { tickMs: 20, frameMs: 30 };

const STALLED: Ages = { tickMs: 42_000, frameMs: 42_000 };

/** A boot wait short enough for a test: a client that is not up yet is asked every 10 ms for 200 ms. */
const BOOT = { wait: "200 millis", poll: "10 millis" } as const;

/** The probe of the fake client, with a restart that `onRestart` acts for and counts, on a server where the player is `listed` or not. */
const probing = (options: {
	readonly ages?: Ages;
	readonly listed?: boolean;
	readonly onRestart?: () => Effect.Effect<void, ClientNotReady>;
	readonly restartAfterSetUp?: boolean;
	/** How many times the player list is asked before it names the player, when `listed`. */
	readonly listedAfter?: number;
	readonly boot?: ProbeOptions["boot"];
	/** A route the bridge refuses, and its status. */
	readonly refused?: { readonly path: string; readonly status: number };
	/** The server's ticks a second, and the client's tick interval in ms. */
	readonly tickRate?: number;
	readonly pace?: number;
}) => {
	mod.agesAre(options.ages ?? HEALTHY);
	mod.paceIs(options.pace ?? 50);
	mod.refuses(options.refused);
	mod.tickGives("applied");
	mod.screenIs("world");
	let restarts = 0;
	let asked = 0;

	const game = scriptedRcon((command) => (command.startsWith("execute if entity @a[name=lamo_p]") && options.listed !== false && ++asked > (options.listedAfter ?? 0) ? "Test passed" : "Test failed"));

	const services = Layer.mergeAll(Layer.succeed(GameConnection, GameConnection.of({ rcon: game.layer })), Bridge.layer(set).pipe(Layer.provide(FetchHttpClient.layer)), Remote.layer(set)).pipe(
		Layer.provideMerge(BunServices.layer),
	);

	const restart = Effect.suspend(() => {
		restarts += 1;

		return options.onRestart?.() ?? Effect.void;
	});

	const run = <A, E>(use: (probe: Effect.Success<ReturnType<typeof readyProbe>>) => Effect.Effect<A, E, Needs>) =>
		Effect.runPromise(
			Effect.gen(function* () {
				const probe = yield* readyProbe(set, { restart, restartAfterSetUp: options.restartAfterSetUp ?? true, boot: options.boot ?? BOOT, tickRate: options.tickRate ?? 20 });
				const exit = yield* Effect.exit(use(probe));

				return { exit, result: yield* probe.result };
			}).pipe(Effect.provide(services)),
		);

	return { run, restarts: () => restarts };
};

test("a ready client passes both steps with its no-op input and lease round trip measured", async () => {
	const probe = probing({});
	const { exit, result } = await probe.run((found) => Effect.andThen(found.ticking, found.ready));

	expect(Exit.isSuccess(exit)).toBe(true);
	expect(probe.restarts()).toBe(0);

	expect(result).toEqual({
		attempts: 2,
		restarts: 0,
		checks: { ticking: true, in_player_list: true, lease_renewal: true, noop_input: true, game_screen: true, frame_fresh: true },
		noop_input_ms: expect.any(Number),
		lease_rtt_ms: expect.any(Number),
		failure: null,
	});
	expect(result?.noop_input_ms).toBeLessThan(2000);
});

test("a probe that has not run has no result", async () => {
	expect((await probing({}).run(() => Effect.void)).result).toBeNull();
});

test("a client that does not tick is restarted and checked again", async () => {
	const probe = probing({ ages: STALLED, onRestart: () => Effect.sync(() => mod.agesAre(HEALTHY)) });
	const { exit, result } = await probe.run((found) => found.ticking);

	expect(Exit.isSuccess(exit)).toBe(true);
	expect(probe.restarts()).toBe(1);
	expect(result).toMatchObject({ attempts: 2, restarts: 1, failure: null, checks: { ticking: true, in_player_list: true } });
});

test("a client that never gets ready is restarted twice, then the probe fails naming the set and the player", async () => {
	const probe = probing({ ages: STALLED });
	const { exit, result } = await probe.run((found) => found.ticking);
	const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;

	expect(error).toBeInstanceOf(ClientNotReady);
	expect(error instanceof ClientNotReady && error.reason).toBe("set lamo_t: the client of lamo_p is not ready after 2 restarts: the client has not ticked for 42.0 s");
	expect(probe.restarts()).toBe(2);
	expect(result).toMatchObject({ attempts: 3, restarts: 2, failure: error instanceof ClientNotReady ? error.reason : null, checks: { ticking: false, in_player_list: null } });
});

test("a player missing from the server's player list fails the probe", async () => {
	const probe = probing({ listed: false });
	const { result } = await probe.run((found) => found.ticking);

	expect(result?.failure).toEndWith("lamo_p is not in the player list of set lamo_t's server, after 0.2 s");
	expect(result?.checks).toMatchObject({ ticking: true, in_player_list: false, noop_input: null });
});

test("a no-op input the client tick does not end within 2 s fails that attempt, and a restart that helps lets the probe go on", async () => {
	const probe = probing({ onRestart: () => Effect.sync(() => mod.tickGives("applied")) });

	mod.tickGives("queued");
	const { exit, result } = await probe.run((found) => found.ticking);

	expect(Exit.isSuccess(exit)).toBe(true);
	expect(result).toMatchObject({ attempts: 2, restarts: 1, checks: { lease_renewal: true, noop_input: true } });
}, 10_000);

test("a restart that fails ends the probe with its reason", async () => {
	const probe = probing({ ages: STALLED, onRestart: () => Effect.fail(new ClientNotReady({ reason: "mc.sh exit 1" })) });
	const { result } = await probe.run((found) => found.ticking);

	expect(probe.restarts()).toBe(1);
	expect(result).toMatchObject({ restarts: 1, failure: "set lamo_t: the client of lamo_p is not ready after 1 restart: the client has not ticked for 42.0 s; mc.sh exit 1" });
});

test("a screen that stays open fails the second step", async () => {
	const probe = probing({});

	mod.screenIs("inventory");
	mod.tickGives("rejected");
	const { result } = await probe.run((found) => found.ready);

	expect(probe.restarts()).toBe(2);
	expect(result).toMatchObject({ checks: { game_screen: false, frame_fresh: null }, failure: expect.stringContaining("still shows the inventory screen") });
});

test("a client that has not ticked yet, or whose player has not joined yet, is asked again until it is up, not restarted", async () => {
	const probe = probing({ ages: { tickMs: undefined, frameMs: 30 }, listedAfter: 3, boot: { wait: "5 seconds", poll: "10 millis" } });

	setTimeout(() => mod.agesAre(HEALTHY), 50);
	const { exit, result } = await probe.run((found) => found.ticking);

	expect(Exit.isSuccess(exit)).toBe(true);
	expect(probe.restarts()).toBe(0);
	expect(result).toMatchObject({ attempts: 1, checks: { ticking: true, in_player_list: true } });
});

test("a client that has not ticked when the boot wait is over is restarted, and the reason names the wait and the mod", async () => {
	const probe = probing({ ages: { tickMs: undefined, frameMs: 30 } });
	const { result } = await probe.run((found) => found.ticking);

	expect(probe.restarts()).toBe(2);
	expect(result?.failure).toEndWith("the client has not ticked, or its mod reports no tick_age_ms in /health: install the current mod, after 0.2 s");
	expect(result?.checks).toMatchObject({ ticking: false, in_player_list: null });
});

test("a client whose screen is out of date for a moment after the set-up is asked again, not restarted", async () => {
	const probe = probing({ refused: { path: "/screen", status: 503 } });

	setTimeout(() => mod.refuses(undefined), 600);
	const { exit } = await probe.run((found) => found.ready);

	expect(Exit.isSuccess(exit)).toBe(true);
	expect(probe.restarts()).toBe(0);
});

test("in free play a client that fails the step after the set-up is not restarted, and the probe says why", async () => {
	const probe = probing({ restartAfterSetUp: false });

	mod.screenIs("inventory");
	mod.tickGives("rejected");
	const { result } = await probe.run((found) => found.ready);

	expect(probe.restarts()).toBe(0);
	expect(result?.failure).toContain("still shows the inventory screen after close_screen; this run restarts no client after its set-up");
});

test("a bridge that refuses the evaluator's token fails the probe at once, without a restart", async () => {
	const probe = probing({ refused: { path: "/health", status: 401 } });
	const { exit, result } = await probe.run((found) => found.ticking);

	expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toBeInstanceOf(ClientNotReady);
	expect(probe.restarts()).toBe(0);
	expect(result).toMatchObject({ attempts: 1, restarts: 0, checks: { ticking: false, in_player_list: null }, failure: expect.stringContaining("HTTP 401") });
});

test("a refusal at a later check, which would restart the client if it did not answer, fails the probe without a restart", async () => {
	const probe = probing({ refused: { path: "/frame", status: 403 } });
	const { exit, result } = await probe.run((found) => found.ready);

	expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toBeInstanceOf(ClientNotReady);
	expect(probe.restarts()).toBe(0);
	expect(result).toMatchObject({ attempts: 1, restarts: 0, checks: { game_screen: true, frame_fresh: false }, failure: expect.stringContaining("HTTP 403") });
});

test("after the set-up, a client that ticks at 20 a second on a server at 40 is not ready and is not restarted, one with fast ticks is ready, and at 20 its pace is not checked", async () => {
	const slow = probing({ tickRate: 40, pace: 50 });
	const { exit, result } = await slow.run((found) => found.ready);

	expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toBeInstanceOf(ClientNotReady);
	expect(slow.restarts()).toBe(0);
	expect(result).toMatchObject({ restarts: 0, checks: { game_screen: true, frame_fresh: true, tick_pace: false }, tick_interval_ms: 50 });

	const fast = await probing({ tickRate: 40, pace: 25 }).run((found) => found.ready);

	expect(Exit.isSuccess(fast.exit)).toBe(true);
	expect(fast.result).toMatchObject({ checks: { tick_pace: true }, tick_interval_ms: 25 });

	const slowAtTwenty = await probing({ tickRate: 20, pace: 120 }).run((found) => found.ready);

	expect(Exit.isSuccess(slowAtTwenty.exit)).toBe(true);
	expect(slowAtTwenty.result?.checks).not.toHaveProperty("tick_pace");
});
