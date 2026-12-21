import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureSet } from "@lamo/tools/testing/fixture-set";
import { Effect, Exit, Fiber, Scope } from "effect";
import { arenaLock } from "../src/arena-lock.ts";
import { placesOf } from "../src/world-backup.ts";

const root = mkdtempSync(join(tmpdir(), "liveeval-arena-lock-"));

/** Takes the lock at `path` in a fiber of its own, held until its scope closes. */
const take = (path: string, scope: Scope.Scope) => Effect.forkChild(Scope.provide(arenaLock(path), scope));

test("a run on another set of the same server waits for the arena, can be interrupted while it waits, and takes it once the first lets go (#325)", async () => {
	const lockOf = (name: string) => placesOf(root, fixtureSet({ name, player: name })).arenaLock;

	await Effect.runPromise(
		Effect.gen(function* () {
			const held = yield* Scope.make();

			yield* Fiber.join(yield* take(lockOf("lamo_a"), held));
			const waiting = yield* take(lockOf("lamo_b"), yield* Scope.make());

			yield* Effect.sleep("500 millis");
			expect(waiting.pollUnsafe()).toBeUndefined();
			yield* Fiber.interrupt(waiting);

			const queued = yield* take(lockOf("lamo_b"), yield* Scope.make());

			yield* Scope.close(held, Exit.void);
			expect(Exit.isSuccess(yield* Fiber.await(queued))).toBe(true);
		}),
	);
});
