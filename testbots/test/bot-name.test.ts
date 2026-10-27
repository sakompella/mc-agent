import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { parseBotName } from "../src/bot-name.ts";

describe("bot names", () => {
	test("accepts tb_ names, including one that contains lamo", () => {
		expect(parseBotName("tb_alpha").isOk()).toBe(true);
		expect(parseBotName("tb_lamo").isOk()).toBe(true);
	});

	test("rejects the agent's own name and other lookalikes", () => {
		for (const name of ["lamo", "tb", "tb_", "TB_alpha", "xtb_alpha", "tb_has space", "tb_seventeen_chars_x"]) {
			expect(parseBotName(name).isErr()).toBe(true);
		}
	});

	test("a name without the tb_ prefix is never accepted", () => {
		fc.assert(
			fc.property(
				fc.string().filter((name) => !name.startsWith("tb_")),
				(name) => parseBotName(name).isErr(),
			),
		);
	});

	test("tb_ plus a suffix is accepted exactly when the name fits 16 characters and uses only letters, digits and underscores", () => {
		const allowed = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_"];
		const suffix = fc.string({ unit: fc.constantFrom(...allowed, " ", "-", "é"), minLength: 1, maxLength: 20, size: "max" });

		fc.assert(
			fc.property(suffix, (rest) => {
				const name = `tb_${rest}`;

				return parseBotName(name).isOk() === (name.length <= 16 && [...rest].every((char) => allowed.includes(char)));
			}),
			{ numRuns: 1_000 },
		);
	});
});
