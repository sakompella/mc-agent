import { expect, test } from "bun:test";
import { Effect } from "effect";
import { attemptAll } from "../src/cleanup-steps.ts";

test("attemptAll runs every step and names each that failed or died", async () => {
	const ran: Array<string> = [];

	const step = (name: string, effect: Effect.Effect<void, string>) =>
		[
			name,
			Effect.andThen(
				Effect.sync(() => void ran.push(name)),
				effect,
			),
		] as const;

	const failures = await Effect.runPromise(attemptAll([step("a", Effect.void), step("b", Effect.fail("no")), step("c", Effect.die(new Error("boom"))), step("d", Effect.void)]));

	expect(ran).toEqual(["a", "b", "c", "d"]);
	expect(failures.map(({ step: name }) => name)).toEqual(["b", "c"]);
	expect(failures[1]?.reason).toBe("boom");
});
