import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fixedRunBodies } from "./request-bodies.ts";

/** Written from b9a2828, before the height grid existed, by write-request-bodies.ts. Not edited by hand. */
const BEFORE_THE_HEIGHT_GRID = join(import.meta.dir, "fixtures", "request-bodies-b9a2828.jsonl");

test("with the height grid off, every request body of a fixed run is byte for byte what b9a2828 sent, for the main model and the movement controller", async () => {
	const bodies = `${(await fixedRunBodies()).join("\n")}\n`;
	expect(bodies.split("\n").length).toBeGreaterThan(10);
	expect(bodies === readFileSync(BEFORE_THE_HEIGHT_GRID, "utf8")).toBe(true);
});
