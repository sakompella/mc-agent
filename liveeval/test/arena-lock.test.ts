import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { IDLE_FILES } from "@lamo/tools/server-use";
import { fixtureSet } from "@lamo/tools/testing/fixture-set";
import { Effect, Exit, Fiber, Result, Scope } from "effect";
import { arenaLock } from "../src/arena-lock.ts";
import { placesOf, readyArena } from "../src/world-backup.ts";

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

test("a run starts the stack the idle check stopped, after it has the arena, and only then", async () => {
	const serverDir = mkdtempSync(join(tmpdir(), "liveeval-server-"));
	const set = fixtureSet({ name: "lamo_w", serverPort: 25_570, serverDir });
	const idle = join(serverDir, "run", "idle");
	const places = placesOf(root, set);
	const lock = places.arenaLock;
	const stopped = join(idle, IDLE_FILES.stopped);
	const calls = join(root, "calls");
	const ready = () => Effect.runPromise(Effect.scoped(Effect.result(readyArena({ root, set, places }))).pipe(Effect.provide(BunServices.layer)));

	/** A tools/mc.sh that notes its arguments and whether the arena and the run lock are held, then exits with `code`. */
	const mcSh = (code: number): void =>
		writeFileSync(
			join(root, "tools", "mc.sh"),
			`echo "$* $(flock -n ${lock} echo free || echo held) $(flock -n ${join(idle, IDLE_FILES.runLock)} echo free || echo held)" >> ${calls}\nexit ${code}\n`,
		);

	mkdirSync(join(root, "tools"));
	mcSh(0);
	expect(Result.isSuccess(await ready())).toBe(true);
	expect(existsSync(calls)).toBe(false);
	expect(existsSync(join(idle, IDLE_FILES.lastUsed))).toBe(true);

	writeFileSync(stopped, "{}");
	expect(Result.isSuccess(await ready())).toBe(true);
	expect(readFileSync(calls, "utf8")).toBe("--set lamo_w wake held held\n");

	mcSh(1);
	const failed = await ready();

	expect(Result.isFailure(failed) && failed.failure.message).toContain("starting set lamo_w (tools/mc.sh --set lamo_w wake) failed: exit 1");
});
