import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fixedRunBodies } from "./request-bodies.ts";

/**
 * First written from b9a2828, before the height grid, the crosshair target and the entities in view existed, by write-request-bodies.ts.
 * Not edited by hand, and not rewritten for them: the three switches are off in this run, so none of them may change a byte. The movement
 * requests were rewritten when the hazard question was removed (ADR-0022): only that question left them, and the main model's requests are
 * still b9a2828's.
 */
const BASELINE = join(import.meta.dir, "fixtures", "request-bodies.jsonl");

test("with the height grid, crosshair and entities switches all off, every request body of a fixed run is byte for byte the saved baseline, for the main model and the movement controller", async () => {
	const bodies = `${(await fixedRunBodies()).join("\n")}\n`;
	expect(bodies.split("\n").length).toBeGreaterThan(10);
	expect(bodies === readFileSync(BASELINE, "utf8")).toBe(true);
});
