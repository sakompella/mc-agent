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
		fc.assert(fc.property(fc.string().filter((name) => !name.startsWith("tb_")), (name) => parseBotName(name).isErr()));
	});

	test("an accepted name starts with tb_ and fits a Minecraft name", () => {
		fc.assert(
			fc.property(fc.string(), (name) => {
				const parsed = parseBotName(name);

				return parsed.isErr() || (parsed.value.startsWith("tb_") && parsed.value.length <= 16);
			}),
		);
	});
});
