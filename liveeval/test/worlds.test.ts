import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { seedOf } from "../src/worlds.ts";

const word = gs.integers({ minValue: 0, maxValue: 2 ** 32 - 1 });

test("a new template's seed is a safe integer whatever the random words, and both signs come up", () => {
	hegel.test((tc) => {
		const seed = seedOf(tc.draw(word), tc.draw(word));

		expect(Number.isSafeInteger(seed)).toBe(true);
	});
	expect(seedOf(2 ** 32 - 1, 2 ** 32 - 1)).toBe(-(2 ** 53 - 1));
	expect(seedOf(2 ** 31 - 1, 2 ** 32 - 1)).toBe(2 ** 53 - 1);
});
