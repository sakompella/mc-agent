import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Bridge } from "@lamo/tools/bridge";
import { Remote } from "@lamo/tools/remote";
import { fixtureSet } from "@lamo/tools/testing/fixture-set";
import { Cause, Deferred, Effect, Exit, Layer, Result } from "effect";
import { FetchHttpClient } from "effect/http";
import { benchStage } from "../src/bench-stage.ts";
import { drawTask, HELPER, taskNamed } from "../src/bench-tasks.ts";
import { type Contestant, human } from "../src/contestant.ts";
import { RunDirTaken } from "../src/run-leaf.ts";
import { Stop } from "../src/runner.ts";
import { specOf } from "../src/run-spec.ts";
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

/**
 * A team run of bench task `task`, seed 0, by players lamo_t and lamo_u on the fake server, which answers the commands `refuse` names with an error, the world's set-up from
 * the template left out. `before` runs on the site once the run's id is known; the test bots' starts, `go`s and stops are kept in order.
 */
const teamRun = (task: string, twist: { readonly before?: (site: Site, runId: string) => void; readonly refuse?: (command: string) => boolean } = {}) => {
	const { site, game, services } = rig(NO_BRIDGE, twist.refuse);
	const bots: Array<string> = [];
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

				const member: Member = { set, entry: { name: set.player }, spec: SPEC, contestant: yield* player, services: memberServices };

				return member;
			}),
		);

		const draw = yield* drawTask(benchTask, 0);
		const stage = yield* benchStage(site, { task: benchTask, seed: 0, draw, template, templates: site.root, server: site.root }, members[0]?.contestant ?? (yield* player), {});

		twist.before?.(site, stage.runId);
		const exit = yield* Effect.exit(runTeam(site, { ...stage, setUp: () => Effect.void }, members, SPEC, 0));

		return { exit, site, stage, draw, commands: [...game.commands], bots };
	}).pipe(Effect.scoped, Effect.provideService(Stop, Stop.of({ requested: Deferred.makeUnsafe<void>() })), Effect.provideService(TestBots, testBots), Effect.provide(services), Effect.runPromise);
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
