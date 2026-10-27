import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { due, Kill, plan } from "../src/interventions.ts";

const reconcile = { exit_code: 0, settled: null };

test("a planned kill is taken at the first poll at or after its time, once", () => {
	const kill = Schema.decodeUnknownSync(Kill)({ kind: "kill", at_s: 60 });
	let kills = 0;
	const agent = Effect.sync(() => ((kills += 1), reconcile));
	const early = Effect.runSync(due(plan(kill), 59.9, agent));
	const taken = Effect.runSync(due(early.interventions, 60.04, agent));
	const after = Effect.runSync(due(taken.interventions, 61, agent));

	expect([early.killed, taken.killed, after.killed, kills]).toEqual([false, true, false, 1]);
	expect(taken.interventions.sent).toEqual([{ kind: "kill", at_s: 60, sent_s: 60, signal: "SIGKILL", reconcile }]);
});

test("a kill's time is seconds of play, 0 or more", () => {
	expect(() => Schema.decodeUnknownSync(Kill)({ kind: "kill", at_s: -1 })).toThrow("a kill's time is seconds of play, 0 or more");
	expect(Effect.runSync(due(plan(undefined), 1e9, Effect.die("no kill planned"))).killed).toBe(false);
});
