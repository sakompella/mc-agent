import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Bridge } from "@lamo/tools/bridge";
import { fakeMod } from "@lamo/tools/testing/fake-control";
import { fixtureSet } from "@lamo/tools/testing/fixture-set";
import { Cause, Effect, Exit, Layer, Result, Scope } from "effect";
import { FetchHttpClient } from "effect/http";
import type { Contestant, Needs } from "../src/contestant.ts";
import { programmingAgent } from "../src/programming-agent.ts";
import { encodeSpec, type LoadedSpec, specOf } from "../src/run-spec.ts";
import { RunFailed } from "../src/world-backup.ts";
import { agentManifest } from "./fixtures.ts";
import { rig } from "./runner-rig.ts";

const modScope = Effect.runSync(Scope.make());

const mod = await Effect.runPromise(fakeMod().pipe(Scope.provide(modScope)));

afterAll(() => Effect.runPromise(Scope.close(modScope, Exit.void)));

const SPEC: LoadedSpec = Result.getOrThrow(
	specOf(
		{
			label: "test",
			set: "lamo_t",
			play: { kind: "early_game", task: "table", seed: 0 },
			seconds: 30,
			agent: { ai_config: { aliases: { main: { route: "anthropic", model: "claude-sonnet-5-5", effort: "high" } } } },
		},
		"programming-agent.test.ts",
	),
);

/** A programming agent on `spec` that runs `script` with the runtime's flags, started on a fake client for `use`, and stopped after it. */
const scriptedAgent = <A>(script: string, use: (player: Contestant, runDir: string) => Effect.Effect<A, RunFailed, Needs | Scope.Scope>, spec: LoadedSpec = SPEC) =>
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
			const player = yield* programmingAgent({ root: site.root, set: frameSet, server: { host: "localhost", port: 25565 }, spec, command: [process.execPath, "-e", script, "--"] });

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

test("a free play run gives the agent the milestones its spec names, for its nudges (#336)", async () => {
	const milestones = [{ title: "an iron sword", needs: "craft it", item: "iron_sword" }];
	const spec: LoadedSpec = { ...SPEC, play: { kind: "free", objective: "Make an iron sword.", milestones } };
	const { runDir } = await Effect.runPromise(scriptedAgent(writesManifest(""), (player, dir) => player.start("Make an iron sword.", 1, dir), spec));

	expect(JSON.parse(readFileSync(join(runDir, "agent-spec.json"), "utf8")).play).toEqual({ kind: "free", objective: "Make an iron sword.", milestones });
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

/** Whether a process `pid` still runs, waiting up to 3 s for it to go. */
const stillRuns = async (pid: number): Promise<boolean> => {
	for (let tries = 0; tries < 30; tries++) {
		try {
			process.kill(pid, 0);
		} catch {
			return false;
		}

		await Bun.sleep(100);
	}

	return true;
};

test("a stopped agent's process group goes with it: what it started and left behind is killed (#345)", async () => {
	const pidFile = join(mkdtempSync(join(tmpdir(), "liveeval-agent-group-")), "left.pid");

	const leavesAChild = `
		const left = require("node:child_process").spawn("sleep", ["60"], { stdio: "ignore" });
		await Bun.write(${JSON.stringify(pidFile)}, String(left.pid));
		process.on("SIGTERM", () => process.exit(0));
		${writesManifest("")}
		setInterval(() => {}, 1000);
	`;

	await Effect.runPromise(scriptedAgent(leavesAChild, (player, dir) => player.start("wait", 1, dir)));

	expect(await stillRuns(Number(readFileSync(pidFile, "utf8")))).toBe(false);
});
