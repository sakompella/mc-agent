import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Duration, Effect, type Scope } from "effect";
import { FetchHttpClient } from "effect/http";
import { Bridge } from "../src/bridge.ts";
import { type ControlOptions, controlSession } from "../src/bridge-control.ts";
import { type FakeMod, fakeMod } from "../src/testing/fake-control.ts";
import { fixtureSet } from "../src/testing/fixture-set.ts";

const tokenFile = join(mkdtempSync(join(tmpdir(), "control-test-")), "bridge-token");

await Bun.write(tokenFile, "token\n");

const withMod = <A, E>(use: (mod: FakeMod) => Effect.Effect<A, E, Bridge | Scope.Scope>): Promise<A> =>
	Effect.gen(function* () {
		const mod = yield* fakeMod();

		return yield* use(mod).pipe(Effect.provide(Bridge.layer(fixtureSet({ bridgeUrl: mod.url, bridgeTokenFile: tokenFile }))));
	}).pipe(Effect.provide(FetchHttpClient.layer), Effect.provide(BunServices.layer), Effect.scoped, Effect.runPromise);

const session = (options?: ControlOptions) => Effect.flatMap(controlSession(options), (control) => Effect.succeed(control));

test("inputs go in order under the session, and control is given back when the scope closes", async () => {
	await withMod((mod) =>
		Effect.gen(function* () {
			yield* Effect.scoped(
				Effect.gen(function* () {
					const control = yield* session();

					expect((yield* control.apply({ tap: ["inventory"] })).state).toBe("applied");
					yield* control.apply({ tap: ["close_screen"] });
				}),
			);

			const inputs = mod.inputs();

			expect(inputs.map((input) => [input.session, input.generation, input.sequence])).toEqual([
				["s1", 1, 1],
				["s1", 1, 2],
			]);
			expect(inputs[0]?.input).toEqual({ tap: ["inventory"] });
			expect(mod.sent("/control/release")).toEqual([{ session: "s1" }]);
		}),
	);
});

test("a renewal's round trip is answered in ms, after the lease was renewed once", async () => {
	await withMod((mod) =>
		Effect.scoped(
			Effect.gen(function* () {
				const control = yield* session();
				const rtt = yield* control.renewRtt;

				expect(rtt).toBeGreaterThanOrEqual(0);
				expect(mod.sent("/control/renew")).toEqual([{ session: "s1", leaseId: "l", leaseMs: 5000 }]);
			}),
		),
	);
});

test("a lapsed lease is taken again", async () => {
	await withMod((mod) =>
		Effect.scoped(
			Effect.gen(function* () {
				const control = yield* session();

				mod.renewWith({ boot: "b", nowMs: 1000, result: "rejected", reason: "no-session" });
				yield* control.apply({ tap: ["use"] });

				expect(mod.inputs().map((input) => [input.session, input.sequence])).toEqual([["s2", 1]]);
			}),
		),
	);
});

test("control another sender took is not taken back", async () => {
	await withMod((mod) =>
		Effect.scoped(
			Effect.gen(function* () {
				const control = yield* session();

				mod.renewWith({ boot: "b", nowMs: 1000, result: "rejected", reason: "foreign-session" });

				const refusal = yield* control.apply({ tap: ["use"] }).pipe(Effect.flip);

				expect(refusal._tag).toBe("Refused");
				expect(mod.inputs()).toEqual([]);
				expect(mod.sessions()).toBe(1);
			}),
		),
	);
});

test("an input the tick never ends times out and is sent once", async () => {
	await withMod((mod) =>
		Effect.scoped(
			Effect.gen(function* () {
				const control = yield* session({ wait: Duration.millis(200) });

				mod.tickGives("queued");

				expect((yield* control.apply({ tap: ["use"] }).pipe(Effect.flip))._tag).toBe("InputNotTaken");
				expect(mod.inputs()).toHaveLength(1);
			}),
		),
	);
});

test("an input the tick rejects is a result, not an error", async () => {
	await withMod((mod) =>
		Effect.scoped(
			Effect.gen(function* () {
				const control = yield* session();

				mod.tickGives("rejected");
				expect((yield* control.apply({ click: { slot: 999, screen: 1 } })).state).toBe("rejected");
			}),
		),
	);
});
