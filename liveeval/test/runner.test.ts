import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Bridge } from "@lamo/tools/bridge";
import { fixtureSet } from "@lamo/tools/testing/fixture-set";
import { type Ages, fakeMod } from "@lamo/tools/testing/fake-control";
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Result, Scope } from "effect";
import { FetchHttpClient } from "effect/http";
import { round } from "@lamo/core/python-numbers";
import { programmingAgent } from "../src/programming-agent.ts";
import { type Contestant, human, type Needs } from "../src/contestant.ts";
import { arenaStage } from "../src/arena-stage.ts";
import { runTrial, Stop } from "../src/runner.ts";
import { RunDirTaken } from "../src/run-leaf.ts";
import type { Site } from "../src/stage.ts";
import { conditionsDigest, encodeSpec, type LoadedSpec, specOf } from "../src/run-spec.ts";
import { drawScene } from "../src/scene-draw.ts";
import { TASKS } from "../src/tasks.ts";
import { RunFailed } from "../src/world-backup.ts";
import { agentManifest } from "./fixtures.ts";
import { PLAYER, rig, TELEMETRY } from "./runner-rig.ts";

const modScope = Effect.runSync(Scope.make());

const mod = await Effect.runPromise(fakeMod().pipe(Scope.provide(modScope)));

afterAll(() => Effect.runPromise(Scope.close(modScope, Exit.void)));

const STARTED = "<contestant started>";

const loaded = specOf(
	{
		label: "test",
		set: "lamo_t",
		play: { kind: "early_game", task: "table", seed: 0 },
		seconds: 30,
		agent: { ai_config: { aliases: { main: { route: "anthropic", model: "claude-sonnet-5-5", effort: "high" } } } },
	},
	"runner.test.ts",
);

const SPEC: LoadedSpec = Result.getOrThrow(loaded);

/** Nothing listens on port 9. */
const NO_BRIDGE = "http://127.0.0.1:9";

/** A human contestant that is done once started, so the run ends after one poll, and marks its start among the commands. */
const contestant = (commands: Array<string>, began: Deferred.Deferred<void>, stop: Effect.Effect<void> = Effect.void, screens: Array<string> = []) =>
	Effect.map(human(PLAYER, { host: "127.0.0.1", port: 25565 }), (person): Contestant => {
		let started = false;

		return {
			...person,
			stop,
			start: () =>
				Effect.andThen(
					Effect.sync(() => {
						started = true;
						commands.push(STARTED);
						screens.push(mod.screen());
					}),
					Deferred.succeed(began, undefined),
				),
			ended: Effect.sync(() => started),
		};
	});

type Stage = Effect.Success<ReturnType<typeof arenaStage>>;

/** How a test bends the usual run: a server that refuses some commands, another contestant or stage, or a second Ctrl-C once the contestant starts. */
interface Twist {
	readonly refuse?: (command: string) => boolean;
	readonly stop?: Effect.Effect<void>;
	readonly contestant?: (person: Contestant) => Contestant;
	readonly stage?: (stage: Stage) => Stage;
	readonly interruptOnStart?: boolean;
	/** The client's open screen when the run begins, and how the tick treats the close. */
	readonly screen?: string;
	readonly closeIs?: "applied" | "rejected";
	/** The contestant readies the set's client as the programming agent does. */
	readonly readiesAsAgent?: boolean;
	/** How old the client's latest tick and the frames it serves are. */
	readonly ages?: Ages;
	/** What restarting the client changes them to; unset, a restart changes nothing. */
	readonly restartedAges?: Ages;
	/** The set's bridge does not answer. */
	readonly bridgeDown?: boolean;
	/** How long the server's telemetry file takes to read, and a second Ctrl-C after the first while it is read. */
	readonly slowTelemetry?: boolean;
	/** How long the server's telemetry file takes to read, in milliseconds, without the second Ctrl-C. */
	readonly telemetryMs?: number;
	/** The site, server and services of an earlier trial, played again; a new site by default. */
	readonly rigged?: ReturnType<typeof rig>;
}

const programmingAgentOn = (site: Site, restartClient: Effect.Effect<void>) =>
	Effect.andThen(
		Effect.sync(() => {
			mkdirSync(join(site.root, "sandbox"), { recursive: true });
			writeFileSync(join(site.root, "sandbox", "image.json"), JSON.stringify({ name: "unused.test/image", tag: "1" }));
		}),
		programmingAgent({ root: site.root, set: site.set, server: { host: "localhost", port: 25565 }, spec: SPEC, restartClient }),
	);

const trial = (twist: Twist = {}) => {
	const rigged = twist.rigged ?? rig(twist.bridgeDown === true ? NO_BRIDGE : mod.url, twist.refuse, twist.telemetryMs ?? (twist.slowTelemetry === true ? 300 : 0));
	const { site, game, services } = rigged;
	const screens: Array<string> = [];
	const restarts: Array<string> = [];

	const restartClient = Effect.sync(() => {
		restarts.push(site.set.name);

		if (twist.restartedAges !== undefined) mod.agesAre(twist.restartedAges);
	});

	mod.screenIs(twist.screen ?? "world");
	mod.tickGives(twist.closeIs ?? "applied");
	mod.agesAre(twist.ages ?? { tickMs: 20, frameMs: 30 });

	return Effect.gen(function* () {
		const scene = yield* drawScene("early_game", 0);
		// SAFETY: scriptedRcon keeps the commands in this array and only appends to it.
		const commands = game.commands as Array<string>;
		const began = yield* Deferred.make<void>();
		const person = yield* contestant(commands, began, twist.stop, screens);
		const agent = twist.readiesAsAgent === true ? yield* programmingAgentOn(site, restartClient) : undefined;
		const ordinary = agent === undefined ? person : { ...person, client: agent.client, ticking: agent.ticking, ready: agent.ready, clientReady: agent.clientReady };
		const player = twist.contestant?.(ordinary) ?? ordinary;
		const drawn = yield* arenaStage(site, scene, TASKS.table, player, { seconds: 30 });
		const stage = twist.stage?.(drawn) ?? drawn;
		const run = yield* Effect.forkChild(runTrial(site, stage, player, SPEC));

		if (twist.interruptOnStart === true) {
			yield* Deferred.await(began);

			if (twist.slowTelemetry === true) {
				run.interruptUnsafe();
				yield* Effect.sleep(100);
				run.interruptUnsafe();
			}

			yield* Fiber.interrupt(run);
		}

		const exit = yield* Fiber.await(run);

		return { exit, commands, screens, restarts, runDir: join(site.runsDir, stage.runId), site, rigged };
	}).pipe(Effect.provideService(Stop, Stop.of({ requested: Deferred.makeUnsafe<void>() })), Effect.provide(services), Effect.runPromise);
};

/** The stage with a checkpoint that keeps why and how long was played in `checkpoints`. */
const checkpointing = (checkpoints: Array<{ why: string; playedS: number }>) => (stage: Stage) => ({
	...stage,
	checkpoint: (_player: string, _dir: string, why: string, playedS: number) =>
		Effect.sync(() => {
			checkpoints.push({ why, playedS });
		}),
});

test("a contestant that loses bridge control fails scoring and checkpoints before world restoration", async () => {
	const checkpoints: Array<{ why: string; playedS: number }> = [];

	const { exit, runDir } = await trial({
		contestant: (person) => ({ ...person, report: () => Effect.fail(new RunFailed({ reason: "bridge control session lost" })) }),
		stage: checkpointing(checkpoints),
	});

	expect(Exit.isFailure(exit)).toBe(true);
	expect(checkpoints).toEqual([{ why: "contestant-ended", playedS: expect.any(Number) }]);
	expect(recordOf(runDir)).toMatchObject({ outcome: "failed", failure: { type: "RunFailed", message: expect.stringContaining("bridge control session lost") } });
	expect(existsSync(join(runDir, "result.json"))).toBe(false);
});

const recordOf = (runDir: string) => JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));

test("a checkpoint charges the play the verifier recorded, not the time the server's telemetry took to read after it", async () => {
	const checkpoints: Array<{ why: string; playedS: number }> = [];
	const { exit, runDir } = await trial({ stage: checkpointing(checkpoints), telemetryMs: 400 });

	expect(Exit.isSuccess(exit)).toBe(true);
	expect(checkpoints.map(({ playedS }) => round(playedS, 1))).toEqual([recordOf(runDir).verifier.run_s]);
});

test("an interrupted run's checkpoint charges the play up to the interrupt, not the cleanup after it", async () => {
	const checkpoints: Array<{ why: string; playedS: number }> = [];
	const playsOn = (person: Contestant): Contestant => ({ ...person, ended: Effect.succeed(false) });
	const { exit } = await trial({ contestant: playsOn, interruptOnStart: true, stage: checkpointing(checkpoints), telemetryMs: 1000 });

	expect(Exit.hasInterrupts(exit)).toBe(true);
	expect(checkpoints).toEqual([{ why: "failed", playedS: expect.any(Number) }]);
	expect(checkpoints[0]?.playedS).toBeLessThan(1);
});

/** A programming agent that runs `script` with the runtime's flags, started on a fake client for `use`, and stopped after it. */
const scriptedAgent = <A>(script: string, use: (player: Contestant, runDir: string) => Effect.Effect<A, RunFailed, Needs | Scope.Scope>) =>
	Effect.gen(function* () {
		const { site, services } = rig(mod.url);
		const sandbox = join(site.root, "sandbox");
		const runDir = join(site.runsDir, "config-test");

		mkdirSync(sandbox, { recursive: true });
		mkdirSync(runDir, { recursive: true });
		writeFileSync(join(sandbox, "image.json"), JSON.stringify({ name: "unused.test/image", tag: "1" }));

		const frames = Bun.serve({
			port: 0,
			fetch: () =>
				new Response(new Uint8Array([1]), {
					headers: { "x-frame-id": "1", "x-screen-id": "1", "x-captured-at-ms": "1", "x-age-ms": "1", "x-encode-ms": "1", "x-source-width": "640", "x-source-height": "480" },
				}),
		});

		const frameSet = fixtureSet({ ...site.set, bridgeUrl: `http://127.0.0.1:${frames.port}` });

		return yield* Effect.gen(function* () {
			const player = yield* programmingAgent({ root: site.root, set: frameSet, server: { host: "localhost", port: 25565 }, spec: SPEC, command: [process.execPath, "-e", script, "--"] });

			yield* player.client;

			return { runDir, used: yield* use(player, runDir).pipe(Effect.ensuring(player.stop)) };
		}).pipe(
			Effect.scoped,
			Effect.provide(Bridge.layer(frameSet).pipe(Layer.provide(FetchHttpClient.layer), Layer.provide(BunServices.layer))),
			Effect.provide(services),
			Effect.ensuring(Effect.promise(() => frames.stop(true))),
		);
	});

/** A script's lines that write the agent's manifest, `fields` over the fixture's, where the runtime would. */
const writesManifest = (fields: string) => `
	const flag = (name) => process.argv[process.argv.indexOf(name) + 1];
	const spec = await Bun.file(flag("--config")).json();
	const records = flag("--runs-root") + "/" + flag("--run-id") + "/records";
	await Bun.write(records + "/manifest.json", JSON.stringify({ ...${JSON.stringify(agentManifest)}, ${fields} }));
`;

test("a programming run gives the agent its spec playing the drawn objective, and records its model and effort in the comparison settings (#208)", async () => {
	const { runDir, used } = await Effect.runPromise(
		scriptedAgent(writesManifest("models: spec.agent.ai_config.aliases, mainModel: spec.agent.model"), (player, dir) =>
			Effect.gen(function* () {
				yield* player.start("wait", 1, dir);

				return { agent: yield* player.agent(dir), settings: yield* player.settings };
			}),
		),
	);

	expect(JSON.parse(readFileSync(join(runDir, "agent-spec.json"), "utf8"))).toEqual(encodeSpec({ ...SPEC, seconds: 1, play: { kind: "free", objective: "wait" } }));
	expect(used.agent.models).toEqual({ main: "anthropic/claude-sonnet-5-5@high" });
	expect(used.settings?.models).toEqual(used.agent.models);
});

test("a finished agent's outcome is read from a manifest the sandbox's parser accepts, a model at effort max included (#258)", async () => {
	const { used } = await Effect.runPromise(
		scriptedAgent(writesManifest('outcome: { ended: "finished", idleS: 0, quietS: 0, lastTurnS: 3532.9, nudges: 0 }'), (player, dir) =>
			Effect.andThen(player.start("wait", 1, dir), player.report(dir)),
		),
	);

	expect(used?.agentOutcome).toBe("finished");
});

test("a manifest the reader refuses fails the run, naming the file, not as a run without an outcome (#258)", async () => {
	const exit = await Effect.runPromiseExit(
		scriptedAgent(writesManifest('outcome: { ended: "finished" }, status: "done"'), (player, dir) => Effect.andThen(player.start("wait", 1, dir), player.report(dir))),
	);

	const failure = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;

	expect(failure).toBeInstanceOf(RunFailed);
	expect(String(failure)).toContain("records/manifest.json");
});

test("a run's record holds the spec it played, its run directory the spec as a file, and its description the spec's conditions digest (#208)", async () => {
	const { exit, runDir } = await trial();

	expect(Exit.isSuccess(exit)).toBe(true);
	const record = recordOf(runDir);

	expect(record.spec).toEqual(encodeSpec(SPEC));
	expect(JSON.parse(readFileSync(join(runDir, "spec.json"), "utf8"))).toEqual(record.spec);
	expect(record.description.spec_digest).toBe(conditionsDigest(SPEC));
});

test("a scored run's record summarizes the resources the evaluator sampled while it played", async () => {
	const { exit, runDir } = await trial();

	expect(Exit.isSuccess(exit)).toBe(true);
	const { resources } = recordOf(runDir).recordings;

	expect(resources).toMatchObject({ load_over_cpus_s: expect.any(Number), gc: null });
	expect(resources.samples).toBe(existsSync(join(runDir, "resources.jsonl")) ? readFileSync(join(runDir, "resources.jsonl"), "utf8").trim().split("\n").length : 0);
});

test("the player's deaths are reset after the set-up and before the contestant starts, and the record counts the run's deaths (#192)", async () => {
	const { exit, commands, runDir } = await trial();

	expect(Exit.isSuccess(exit)).toBe(true);
	const reset = commands.indexOf(`scoreboard players set ${PLAYER} deaths 0`);

	expect(reset).toBeGreaterThan(commands.indexOf("scoreboard objectives add deaths deathCount"));
	expect(reset).toBeGreaterThan(commands.findLastIndex((command) => command.startsWith(`tp ${PLAYER} `) && !command.includes("900.5")));
	expect(reset).toBeLessThan(commands.indexOf(STARTED));
	expect(recordOf(runDir).verifier.deaths).toBe(2);
});

/** Each file under `dir`, by its path there, with its bytes. */
const filesIn = (dir: string) =>
	Object.fromEntries(
		readdirSync(dir, { recursive: true, encoding: "utf8" })
			.filter((path) => statSync(join(dir, path)).isFile())
			.map((path) => [path, readFileSync(join(dir, path))]),
	);

test("an attempt under the run id of an earlier one is refused before the world is touched, and leaves the earlier run's files as they were", async () => {
	const first = await trial();
	const before = filesIn(first.runDir);
	const played = first.commands.length;
	const again = await trial({ rigged: first.rigged });

	expect(Exit.isSuccess(first.exit)).toBe(true);
	expect(Exit.isFailure(again.exit) ? Cause.squash(again.exit.cause) : undefined).toBeInstanceOf(RunDirTaken);
	expect(filesIn(first.runDir)).toEqual(before);
	expect(again.commands.slice(played).filter((command) => command.startsWith("clone ") || command === STARTED)).toEqual([]);
});

test("a scored run puts the arena and the spawnpoint back and drops their recovery records", async () => {
	const { exit, runDir, site } = await trial();

	expect(Exit.isSuccess(exit)).toBe(true);
	expect(recordOf(runDir).outcome).toBe("scored");
	expect(existsSync(join(runDir, "result.json"))).toBe(true);
	expect(existsSync(site.places.changes)).toBe(false);
	expect(existsSync(site.places.respawnRecord(PLAYER, site.set.player))).toBe(false);
});

test("a failed cleanup step leaves the later steps attempted, the recovery record kept and a failed record beside the score (#170, #324)", async () => {
	const fromBackup = (command: string): boolean => command.startsWith("clone ") && Number(command.split(" ")[1]) > 1500;
	const { exit, commands, runDir, site } = await trial({ refuse: fromBackup });

	expect(Exit.isFailure(exit)).toBe(true);
	expect(String(Exit.isFailure(exit) ? exit.cause : "")).toContain("PartialCleanup");
	expect(existsSync(site.places.changes)).toBe(true);
	const restoring = commands.findLastIndex((command) => command.startsWith("clone "));

	expect(commands.slice(restoring).some((command) => command.startsWith("gamerule ") || command.startsWith("time set"))).toBe(true);
	expect(commands.slice(restoring)).toContain("scoreboard objectives remove deaths");
	const record = recordOf(runDir);

	expect(record.outcome).toBe("failed");
	expect(record.failure.type).toBe("PartialCleanup");
	expect(JSON.parse(readFileSync(join(runDir, "verifier.json"), "utf8"))).toMatchObject({ end: "contestant-ended", deaths: 2 });
	expect(existsSync(join(runDir, "result.json"))).toBe(false);
});

test("a contestant whose stop dies still has the world put back over RCON, and the failure is named (#170)", async () => {
	const { exit, commands, runDir, site } = await trial({ stop: Effect.die(new Error("stop hung")) });

	expect(Exit.isFailure(exit)).toBe(true);
	expect(commands.slice(commands.indexOf(STARTED))).toContain("scoreboard objectives remove deaths");
	expect(existsSync(site.places.changes)).toBe(false);
	expect(recordOf(runDir).failure.message).toContain("contestant stop: stop hung");
});

test("a set-up that fails after the arena is saved still puts the arena back, and leaves a failed record", async () => {
	const failingSetUp = (stage: Stage): Stage => ({ ...stage, setUp: () => Effect.andThen(stage.setUp(), Effect.fail(new RunFailed({ reason: "failure after backup" }))) });
	const { exit, runDir, site } = await trial({ stage: failingSetUp });

	expect(Exit.isFailure(exit)).toBe(true);
	expect(existsSync(site.places.changes)).toBe(false);
	expect(recordOf(runDir).failure).toEqual({ type: "RunFailed", message: "failure after backup" });
});

test("an interrupted run still puts the arena and the spawnpoint back, and leaves a failed record", async () => {
	const playsOn = (person: Contestant): Contestant => ({ ...person, ended: Effect.succeed(false) });
	const { exit, runDir, site } = await trial({ contestant: playsOn, interruptOnStart: true });

	expect(Exit.hasInterrupts(exit)).toBe(true);
	expect(existsSync(site.places.changes)).toBe(false);
	expect(existsSync(site.places.respawnRecord(PLAYER, site.set.player))).toBe(false);
	expect(recordOf(runDir).failure.type).toBe("Interrupted");
});

test("an interrupted run, and a run that fails after the contestant started, still copy the server's telemetry into its run directory (#248)", async () => {
	const playsOn = (person: Contestant): Contestant => ({ ...person, ended: Effect.succeed(false) });
	const interrupted = await trial({ contestant: playsOn, interruptOnStart: true });
	const failed = await trial({ contestant: (person) => ({ ...person, start: () => Effect.fail(new RunFailed({ reason: "the contestant did not start" })) }) });

	expect(Exit.hasInterrupts(interrupted.exit)).toBe(true);
	expect(Exit.isFailure(failed.exit)).toBe(true);

	for (const { runDir } of [interrupted, failed]) expect(readFileSync(join(runDir, "server.jsonl"), "utf8")).toBe(TELEMETRY);
});

test("more signals while the server's telemetry is being read do not cut the copy short, and it is made once (#248)", async () => {
	const playsOn = (person: Contestant): Contestant => ({ ...person, ended: Effect.succeed(false) });
	const { exit, runDir, commands } = await trial({ contestant: playsOn, interruptOnStart: true, slowTelemetry: true });

	expect(Exit.hasInterrupts(exit)).toBe(true);
	expect(readFileSync(join(runDir, "server.jsonl"), "utf8")).toBe(TELEMETRY);
	expect(commands.filter((command) => command === "lamo run stop")).toHaveLength(1);
});

test("a contestant whose report fails after the run leaves a failed record and no result", async () => {
	const unreadable = (person: Contestant): Contestant => ({ ...person, report: () => Effect.fail(new RunFailed({ reason: "trace missing" })) });
	const { exit, runDir, site } = await trial({ contestant: unreadable });

	expect(Exit.isFailure(exit)).toBe(true);
	expect(existsSync(site.places.changes)).toBe(false);
	expect(recordOf(runDir).failure).toEqual({ type: "RunFailed", message: "trace missing" });
	expect(existsSync(join(runDir, "result.json"))).toBe(false);
});

test("a screen left open by the previous run is closed before the agent starts (#219)", async () => {
	const { exit, screens } = await trial({ screen: "inventory", readiesAsAgent: true });

	expect(Exit.isSuccess(exit)).toBe(true);
	expect(screens).toEqual(["world"]);
});

test("a death screen left by the previous run is respawned from and closed before the agent starts (#219)", async () => {
	const { exit, screens } = await trial({ screen: "death", readiesAsAgent: true });

	expect(Exit.isSuccess(exit)).toBe(true);
	expect(screens).toEqual(["world"]);
});

test("a run whose agent's screen will not close fails before the agent starts (#219)", async () => {
	const { exit, commands, screens, runDir } = await trial({ screen: "inventory", closeIs: "rejected", readiesAsAgent: true });

	expect(Exit.isFailure(exit)).toBe(true);
	expect(commands).not.toContain(STARTED);
	expect(screens).toEqual([]);
	expect(recordOf(runDir)).toMatchObject({ outcome: "failed", failure: { type: "ClientNotReady" } });
});

test("a run whose agent's client keeps not ticking restarts it twice, then fails before the agent starts, naming the set and player (#256, #263)", async () => {
	const { exit, commands, restarts, runDir } = await trial({ readiesAsAgent: true, ages: { tickMs: 42_000, frameMs: 42_000 } });

	expect(Exit.isFailure(exit)).toBe(true);
	expect(commands).not.toContain(STARTED);
	expect(restarts).toEqual(["lamo_t", "lamo_t"]);

	expect(recordOf(runDir)).toMatchObject({
		outcome: "failed",
		failure: { type: "ClientNotReady", message: expect.stringContaining("set lamo_t: the client of lamo_t is not ready after 2 restarts") },
		client_ready: { attempts: 3, restarts: 2, checks: { ticking: false, in_player_list: null }, failure: expect.stringContaining("has not ticked for 42.0 s") },
	});
});

test("a client that ticks again after a restart goes on, and the record keeps the probe's result (#263, #257)", async () => {
	const { exit, restarts, runDir } = await trial({ readiesAsAgent: true, ages: { tickMs: 42_000, frameMs: 42_000 }, restartedAges: { tickMs: 20, frameMs: 30 } });

	expect(Exit.isSuccess(exit)).toBe(true);
	expect(restarts).toHaveLength(1);

	expect(recordOf(runDir).client_ready).toEqual({
		attempts: 3,
		restarts: 1,
		checks: { ticking: true, in_player_list: true, lease_renewal: true, noop_input: true, game_screen: true, frame_fresh: true },
		noop_input_ms: expect.any(Number),
		lease_rtt_ms: expect.any(Number),
		failure: null,
	});
});

test("a client that has no frame yet is restarted by the probe and recorded as it is after the restart, with its frame size (#263)", async () => {
	const { exit, restarts, runDir } = await trial({ readiesAsAgent: true, ages: { tickMs: 20, frameMs: undefined }, restartedAges: { tickMs: 20, frameMs: 30 } });

	expect(Exit.isSuccess(exit)).toBe(true);
	expect(restarts).toHaveLength(1);
	expect(recordOf(runDir).description.client).toMatchObject({ minecraft: "1.21.11", frame: { width: 854, height: 480 } });
});

test("a run whose agent's client serves only an old frame fails before the agent starts (#256)", async () => {
	const { exit, commands, runDir } = await trial({ readiesAsAgent: true, ages: { tickMs: 20, frameMs: 60_000 } });

	expect(Exit.isFailure(exit)).toBe(true);
	expect(commands).not.toContain(STARTED);
	expect(recordOf(runDir)).toMatchObject({ outcome: "failed", failure: { type: "ClientNotReady" } });
});

test("a human run starts without the set's bridge and leaves the agent's client as it was (#219)", async () => {
	const { exit, commands } = await trial({ screen: "inventory", bridgeDown: true });

	expect(Exit.isSuccess(exit)).toBe(true);
	expect(commands).toContain(STARTED);
	expect(mod.screen()).toBe("inventory");
});
