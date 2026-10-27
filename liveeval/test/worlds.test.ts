import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { loadTemplate, seedOf } from "../src/worlds.ts";

const word = gs.integers({ minValue: 0, maxValue: 2 ** 32 - 1 });

test("a new template's seed is a safe integer whatever the random words, and both signs come up", () => {
	hegel.test((tc) => {
		const seed = seedOf(tc.draw(word), tc.draw(word));

		expect(Number.isSafeInteger(seed)).toBe(true);
	});
	expect(seedOf(2 ** 32 - 1, 2 ** 32 - 1)).toBe(-(2 ** 53 - 1));
	expect(seedOf(2 ** 31 - 1, 2 ** 32 - 1)).toBe(2 ** 53 - 1);
});

test("a template Python made with a 64-bit seed loads with the seed exact", async () => {
	const root = mkdtempSync(join(tmpdir(), "liveeval-templates-"));

	mkdirSync(join(root, "T9a"));
	writeFileSync(
		join(root, "T9a", "template.json"),
		'{"name": "T9a", "task": "T9a", "seed": -1756751152973089394, "start": [16, 0], "sha256": "6f27", "built_at": "2026-10-26T04:50:24.929Z", "paper": null, "scan": {"bell": 174}}',
	);
	const template = await Effect.runPromise(loadTemplate("T9a", root).pipe(Effect.provide(BunServices.layer)));

	expect(template.seed).toBe(-1756751152973089394n);
});
