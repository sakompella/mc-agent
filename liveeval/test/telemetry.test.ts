import { expect, test } from "bun:test";
import { Remote } from "@lamo/tools/remote";
import { fixtureSet } from "@lamo/tools/testing/fixture-set";
import { Effect, Result } from "effect";
import { serverEvents, Telemetry } from "../src/telemetry.ts";

test("a server.jsonl keeps each event's own fields, and leaves out a line cut short", () => {
	const text = [
		JSON.stringify({ tick: 1, ms: 1000, player: null, type: "run_start", run: "r" }),
		JSON.stringify({ tick: 2, ms: 1050, player: "lamo", type: "chat", message: "hi" }),
		'{"tick": 3, "ms": 11',
	].join("\n");

	expect(serverEvents(text)).toEqual([
		{ tick: 1, ms: 1000, player: null, type: "run_start", run: "r" },
		{ tick: 2, ms: 1050, player: "lamo", type: "chat", message: "hi" },
	]);
});

test("a run's events are read under the server directory: the checkout for a local server, the set's MC_SERVER_DIR over ssh, and none over ssh without one", async () => {
	const read: string[] = [];
	const remote = Remote.of({ run: () => Effect.die("not used"), read: (_host, path) => Effect.sync(() => read.push(path)).pipe(Effect.as("")) });

	const events = (overrides: Parameters<typeof fixtureSet>[0]) =>
		Effect.runPromise(
			Effect.result(
				Effect.gen(function* () {
					return yield* (yield* Telemetry).events("r1");
				}),
			).pipe(Effect.provide(Telemetry.layer(fixtureSet(overrides), "/checkout")), Effect.provideService(Remote, remote)),
		);

	expect(await events({})).toEqual(Result.succeed(""));
	expect(await events({ serverSsh: ["ssh", "server-host"], serverDir: "mc" })).toEqual(Result.succeed(""));
	expect(read).toEqual(["/checkout/server/plugins/LamoTelemetry/runs/r1.jsonl", "mc/server/plugins/LamoTelemetry/runs/r1.jsonl"]);
	const unset = await events({ serverSsh: ["ssh", "server-host"] });

	expect(Result.isFailure(unset) && unset.failure.message).toContain("MC_SERVER_DIR");
	expect(read).toHaveLength(2);
});
