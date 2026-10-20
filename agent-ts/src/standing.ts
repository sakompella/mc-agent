import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The standing file: the system prompt of the main conversation, so it heads every context window (ADR-0023). */
export const STANDING_FILE = join(import.meta.dir, "..", "prompts", "agent.md");

export function readStanding(searchGuidance = false): string {
	const standing = readFileSync(STANDING_FILE, "utf8").trimEnd();

	return searchGuidance ? `${standing}\n\n${readFileSync(join(import.meta.dir, "..", "prompts", "search.md"), "utf8").trimEnd()}` : standing;
}
