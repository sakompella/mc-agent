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
 * Not rewritten for cruise (#11): the run is careful, so the hold and pulse slots, the drive and the action mode changed no byte.
 * Extended for careful movement (#10): the careful bodies of the same packets, on Sonnet and on Haiku at medium effort, were appended
 * after the movement bodies; every earlier line is the same bytes.
 * Rewritten for the action mode line (#12): the main model's seven bodies gained one line, "Action mode: careful. ...", before the screen text of every
 * notice and nothing else; every movement and careful body is the same bytes. The mind's model is not in the fixed run, so Opus 5.5 changed none.
 * Rewritten for the mind's `mode` tool (#13): the main model's seven bodies gained the `mode` tool after `move`, `move`'s description and the mode line
 * of every notice use the one wording of the layers (describe.ts); the decider, haiku and careful bodies are the same bytes.
 * Rewritten for careful movement's cruise answer (#13): the 44 careful bodies differ in their `system` text only, by the one answer line; the main model's
 * and the decider and haiku bodies are the same bytes.
 * Rewritten again for the `mode` tool's description (#13): the main model's seven bodies changed in one sentence of that description, and nothing else.
 * Rewritten when a claim stopped waiting for a second look (#24): the seventh main body's first `say` result reads "Said in game chat. Your claim was
 * recorded." where it read "Not sent yet: ..."; no other body changed.
 * Rewritten for the mind's `reconsider` tool (#26): the main model's seven bodies gained the tool after `say`, and the cache marker moved from `say` to it;
 * nothing else changed.
 * Rewritten when the Decider was pinned to its dated name: the 22 decider bodies changed in their `model` field only; no other body changed.
 */
const BASELINE = join(import.meta.dir, "fixtures", "request-bodies.jsonl");

test("with the height grid, crosshair and entities switches all off, every request body of a fixed run is byte for byte the saved baseline, for the main model, the movement controller and careful movement", async () => {
	const bodies = `${(await fixedRunBodies()).join("\n")}\n`;
	expect(bodies.split("\n").length).toBeGreaterThan(10);
	expect(bodies === readFileSync(BASELINE, "utf8")).toBe(true);
});
