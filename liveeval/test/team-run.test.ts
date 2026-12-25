import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Bridge } from "@lamo/tools/bridge";
import { Remote } from "@lamo/tools/remote";
import type { GameSet } from "@lamo/tools/site";
import { fixtureSet } from "@lamo/tools/testing/fixture-set";
import { Cause, Deferred, Effect, Exit, Layer, Result, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { arenaLock } from "../src/arena-lock.ts";
import { benchStage } from "../src/bench-stage.ts";
import { drawTask, HELPER, taskNamed } from "../src/bench-tasks.ts";
import { optionsFiles } from "../src/client-options.ts";
import { ClientNotReady } from "../src/client-ready.ts";
import { type Contestant, human } from "../src/contestant.ts";
import { agentSettings } from "../src/run-files.ts";
import { RunDirTaken } from "../src/run-leaf.ts";
import { RunRecord } from "../src/run-record.ts";
import { Stop } from "../src/runner.ts";
import { conditionsDigest, specOf } from "../src/run-spec.ts";
import type { Site } from "../src/stage.ts";
import { type Member, memberRunId, runTeam } from "../src/team.ts";
import { TestBots } from "../src/test-bots.ts";
import { PLAYER, rig } from "./runner-rig.ts";

/** Nothing listens on port 9: a team of people needs no bridge. */
const NO_BRIDGE = "http://127.0.0.1:9";

const SPEC = Result.getOrThrow(
	specOf(
		{
			label: "team",
			set: "lamo_t",
			play: { kind: "bench", task: "T5", seed: 0, template: "T5" },
			agent: { ai_config: { aliases: { main: { route: "anthropic", model: "claude-sonnet-5-5", effort: "medium" } } } },
			team: { players: [{ set: "lamo_t" }, { set: "lamo_u" }] },
		},
		"team-run.test.ts",
	),
);

/** A person who is done once started, so the team's run ends after one poll. */
const player = Effect.map(human(PLAYER, { host: "127.0.0.1", port: 25565 }), (person): Contestant => {
	let started = false;

	return { ...person, start: () => Effect.sync(() => void (started = true)), ended: Effect.sync(() => started) };
});

interface Twist {
	readonly before?: (site: Site, runId: string) => void;
	readonly refuse?: (command: string) => boolean;
	/** Another run holds the arena, and the first stop signal comes while this one waits for it. */
	readonly stoppedInQueue?: boolean;
	/** The contestant of the player of `set`, from the person who is done once started. */
	readonly member?: (set: GameSet, person: Contestant) => Contestant;
}

/**
 * A team run of bench task `task`, seed 0, by players lamo_t and lamo_u on the fake server, which answers the commands `refuse` names with an error, the world's set-up from
 * the template left out. `before` runs on the site once the run's id is known; the test bots' starts, `go`s and stops are kept in order.
 */
const teamRun = (task: string, twist: Twist = {}) => {
	const { site, game, services } = rig(NO_BRIDGE, twist.refuse);
	const bots: Array<string> = [];
	const requested = Deferred.makeUnsafe<void>();
	const template = { name: task, task, seed: 1, start: [0, 0] as const, sha256: "a".repeat(64), built_at: "2026-12-05T00:00:00Z", paper: null, scan: {} };
	const benchTask = taskNamed(task);

	if (benchTask === undefined) throw new RangeError(`no task ${task}`);

	const testBots = TestBots.of({
		start: (bot) =>
			Effect.sync(() => {
				bots.push(`start ${bot.name}`);

				return { name: bot.name, go: Effect.sync(() => void bots.push(`go ${bot.name}`)), stop: Effect.sync(() => void bots.push(`stop ${bot.name}`)) };
			}),
	});

	return Effect.gen(function* () {
		const sets = [site.set, fixtureSet({ name: "lamo_u", player: "lamo_u", bridgeUrl: NO_BRIDGE, bridgeTokenFile: site.set.bridgeTokenFile })];

		const members = yield* Effect.forEach(sets, (set) =>
			Effect.gen(function* () {
				const memberServices = yield* Layer.build(Layer.mergeAll(Bridge.layer(set).pipe(Layer.provide(FetchHttpClient.layer)), Remote.layer(set)));

				const person = yield* player;
				const member: Member = { set, entry: { name: set.player }, spec: SPEC, contestant: twist.member?.(set, person) ?? person, services: memberServices };

				return member;
			}),
		);

		const draw = yield* drawTask(benchTask, 0);
		const stage = yield* benchStage(site, { task: benchTask, seed: 0, draw, template, templates: site.root, server: site.root }, members[0]?.contestant ?? (yield* player), {});

		twist.before?.(site, stage.runId);

		if (twist.stoppedInQueue === true) {
			yield* arenaLock(site.places.arenaLock);
			yield* Effect.forkChild(Effect.delay(Deferred.succeed(requested, undefined), "300 millis"));
		}

		const exit = yield* Effect.exit(runTeam(site, { ...stage, setUp: () => Effect.void }, members, SPEC, 0).pipe(Effect.timeout("4 seconds")));

		return { exit, site, stage, draw, commands: [...game.commands], bots };
	}).pipe(Effect.scoped, Effect.provideService(Stop, Stop.of({ requested })), Effect.provideService(TestBots, testBots), Effect.provide(services), Effect.runPromise);
};

test("a team run whose later player's run directory exists already is refused before the world is touched, and leaves that directory as it was", async () => {
	const earlier = '{"outcome":"scored"}\n';
	let taken = "";

	const { exit, site, stage, commands } = await teamRun("T5", {
		before: (at, runId) => {
			taken = join(at.runsDir, memberRunId(runId, "lamo_u"));
			mkdirSync(taken, { recursive: true });
			writeFileSync(join(taken, "run.json"), earlier);
		},
	});

	expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toBeInstanceOf(RunDirTaken);
	expect(readFileSync(join(taken, "run.json"), "utf8")).toBe(earlier);
	expect(existsSync(join(site.runsDir, stage.runId))).toBe(false);
	expect(existsSync(join(site.runsDir, memberRunId(stage.runId, "lamo_t")))).toBe(false);
	expect(commands).toEqual([]);
});

test("the first stop signal ends a team run that waits for the arena, before it sends the server a command or makes a run directory (#325)", async () => {
	const { exit, site, commands } = await teamRun("T5", { stoppedInQueue: true });

	expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
	expect(commands).toEqual([]);
	expect(existsSync(site.runsDir)).toBe(false);
});

const whitelisting = (commands: ReadonlyArray<string>) => commands.filter((command) => command.startsWith("whitelist add") || command.startsWith("whitelist remove"));

test("a team run whitelists its test bot, starts it once, sends it go once the agents started, and stops it and takes its whitelisting back at the end", async () => {
	const { exit, commands, bots } = await teamRun("T5");

	expect(Exit.isSuccess(exit)).toBe(true);
	expect(bots).toEqual([`start ${HELPER}`, `go ${HELPER}`, `stop ${HELPER}`]);
	expect(whitelisting(commands)).toEqual([`whitelist add ${HELPER}`, `whitelist remove ${HELPER}`]);
});

test("a team run whose set-up fails after its test bot started stops the bot it never sent go, and takes its whitelisting back", async () => {
	const { exit, commands, bots } = await teamRun("T5", { refuse: (command) => /^data get entity \S+ Pos$/.test(command) });

	expect(Exit.isFailure(exit)).toBe(true);
	expect(bots).toEqual([`start ${HELPER}`, `stop ${HELPER}`]);
	expect(whitelisting(commands)).toEqual([`whitelist add ${HELPER}`, `whitelist remove ${HELPER}`]);
});

/** The run records of lamo_t and lamo_u in team run `runId`. */
const recordsOf = (site: Site, runId: string) =>
	["lamo_t", "lamo_u"].map((name) => Schema.decodeUnknownSync(RunRecord)(JSON.parse(readFileSync(join(site.runsDir, memberRunId(runId, name), "run.json"), "utf8"))));

test("a team run whose client fails its check before the world is set up fails each player's run, and clears no inventory and leaves the world alone", async () => {
	const offline = Effect.fail(new ClientNotReady({ reason: "offline" }));
	const { exit, commands, site, stage } = await teamRun("T5", { member: (set, person) => (set.player === "lamo_u" ? { ...person, ticking: offline } : person) });
	const records = recordsOf(site, stage.runId);

	expect(Exit.isFailure(exit)).toBe(true);
	expect(records.map((record) => record.outcome)).toEqual(["failed", "failed"]);
	expect(commands.filter((command) => command.startsWith("clear ") || command.includes("world unload") || command.includes("objectives remove"))).toEqual([]);
});

test("a team run whose cleanup fails keeps each player's score beside its failed record (#324)", async () => {
	const { exit, site, stage } = await teamRun("T5", { refuse: (command) => command.includes("world unload") });

	expect(String(Exit.isFailure(exit) ? exit.cause : "")).toContain("PartialCleanup");
	expect(recordsOf(site, stage.runId).map((record) => (record.outcome === "failed" ? record.failure.type : record.outcome))).toEqual(["PartialCleanup", "PartialCleanup"]);

	for (const name of ["lamo_t", "lamo_u"]) {
		expect(JSON.parse(readFileSync(join(site.runsDir, memberRunId(stage.runId, name), "verifier.json"), "utf8"))).toMatchObject({ end: "contestant-ended", bench: { team_run: stage.runId } });
	}
});

/** Each player's record of a scored team run of T5, its client's `options.txt` written with `fov:1` first, which lamo_t's agent changes as it starts. */
const optionsRun = async () => {
	const written = new Map<string, string>();

	const { exit, site, stage } = await teamRun("T5", {
		before: (at) => {
			for (const name of ["lamo_t", "lamo_u"]) {
				const path = optionsFiles(at.root, fixtureSet({ name, player: name })).options;

				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(path, "fov:1\n");
				written.set(name, path);
			}
		},
		member: (set, person) => ({
			...person,
			start: (...args) =>
				Effect.andThen(
					person.start(...args),
					Effect.sync(() => (set.player === "lamo_t" ? writeFileSync(written.get(set.player) ?? "", "fov:0\n") : undefined)),
				),
		}),
	});

	expect(Exit.isSuccess(exit)).toBe(true);

	return recordsOf(site, stage.runId);
};

test("a team player whose client options changed has an options-changed run; its teammate's run stays ok", async () => {
	const records = await optionsRun();

	expect(records.map((record) => (record.outcome === "scored" ? record.validity.status : record.outcome))).toEqual(["options-changed", "ok"]);
});

test("each player's description keeps its own spec digest beside the team's digest, which every player shares", async () => {
	const records = await optionsRun();
	const teams = records.map((record) => record.description?.team_digest);

	expect(records.map((record) => record.description?.spec_digest)).toEqual([conditionsDigest(SPEC), conditionsDigest(SPEC)]);
	expect(teams[0]).toBeString();
	expect(teams[1]).toBe(teams[0]);
});

test("teams that differ only in what lay in one player's knowledge seed have different digests, and every player of a team shares its digest", async () => {
	const digestOf = async (seedSha256: string) => {
		const { site, stage } = await teamRun("T5", {
			member: (set, person) => ({ ...person, settings: Effect.succeed({ ...agentSettings(null, []), knowledge: { seedSha256: set.player === "lamo_u" ? seedSha256 : "a".repeat(64) } }) }),
		});

		const digests = new Set(recordsOf(site, stage.runId).map((record) => record.description?.team_digest));

		expect(digests.size).toBe(1);

		return [...digests][0];
	};

	const [first, again, other] = [await digestOf("b".repeat(64)), await digestOf("b".repeat(64)), await digestOf("c".repeat(64))];

	expect(first).toBeString();
	expect(again).toBe(first);
	expect(other).not.toBe(first);
});
