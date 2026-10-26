import { expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Effect, Option } from "effect";
import { Command } from "effect/cli";
import { type Flags, joinBlockChange, parseBlock, viewerFeedCheck } from "../src/viewer-feed-check.ts";

const parsed = async (args: ReadonlyArray<string>): Promise<Flags> => {
	let seen: Flags | undefined;
	const command = viewerFeedCheck((flags) => Effect.sync(() => void (seen = flags)));

	await Effect.runPromise(Command.runWith(command, { version: "0.0.0" })(joinBlockChange(args)).pipe(Effect.provide(BunServices.layer)));

	if (seen === undefined) throw new Error("the command did not run");

	return seen;
};

test("a connected viewer is the default: --expect-off is not needed", async () => {
	expect((await parsed(["out"])).expectOff).toBe(false);
	expect((await parsed(["out", "--expect-off"])).expectOff).toBe(true);
});

test("--block-change takes three separate integers, as the Python tool does, wherever it is among the flags", async () => {
	expect((await parsed(["out", "--block-change", "1", "-2", "3"])).blockChange).toEqual(Option.some("1,-2,3"));
	expect((await parsed(["--block-change", "4", "5", "6", "--seconds", "9", "out"])).seconds).toBe(9);
	expect((await parsed(["out"])).blockChange).toEqual(Option.none());
});

test("a block that is not three integers is refused", () => {
	expect(parseBlock("1,-2,3")).toEqual([1, -2, 3]);

	for (const text of ["1,2", "1,2,3,4", "1.5,2,3", "a,b,c", "1,,3", ""]) expect(parseBlock(text)).toBeUndefined();
});
