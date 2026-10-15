import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fixedRunBodies } from "./request-bodies.ts";

/**
 * First written from 672b283, before the height grid existed, by write-request-bodies.ts. Not edited by hand. The movement requests were
 * rewritten when the hazard question was removed (ADR-0022): only that question left them. The main model's requests were rewritten for the
 * standing file (ticket #5): the system text, `say` and `recall`, and the first user message differ; the movement requests did not change.
 * Rewritten when a controller began to wait for a picture taken after its last applied input (control contract, rule 5): the fixed run has one
 * movement decision fewer in its 30 s, and the main model's transcripts carry the changed timing. No request's wording changed.
 * Not rewritten for the crosshair target or the entities in view: those switches and the height grid's are off in this run, so none may change a byte.
 */
const BASELINE = join(import.meta.dir, "fixtures", "request-bodies.jsonl");

test("with the height grid, crosshair and entities switches all off, every request body of a fixed run is byte for byte the saved baseline, for the main model and the movement controller", async () => {
	const bodies = `${(await fixedRunBodies()).join("\n")}\n`;
	expect(bodies.split("\n").length).toBeGreaterThan(10);
	expect(bodies === readFileSync(BASELINE, "utf8")).toBe(true);
});
