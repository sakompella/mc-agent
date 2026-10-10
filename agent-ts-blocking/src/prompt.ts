import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./bridge.ts";
import type { Action } from "./controls.ts";

/** The system prompt and the per-step text live in the files of `prompts/`, shared with the other harness. Never copy their text into code. */
export const PROMPT_DIR = join(REPO_ROOT, "prompts");
export const MEMORY_STEPS = 5;

export type Prompts = { system: string; step: string };

export const DEFAULT_PROMPT = "v01";

/** Read as UTF-8 with the trailing newlines removed, as v0.1's `load_prompt` did. */
const readPrompt = (dir: string, stem: string, variant: string): string => {
	const suffix = variant === DEFAULT_PROMPT ? "" : `_${variant}`;
	return readFileSync(join(dir, `${stem}${suffix}.md`), "utf8").replace(/\n+$/, "");
};

/** Only the variants that need `{notes}` are not ported: this harness keeps no notes. */
export function loadPrompts(dir = PROMPT_DIR, variant = DEFAULT_PROMPT): Prompts {
	const prompts = { system: readPrompt(dir, "system", variant), step: readPrompt(dir, "step", variant) };
	if (prompts.step.includes("{notes}")) throw new Error(`prompt variant ${variant} needs {notes}, which this harness does not keep`);
	return prompts;
}

/** The agent's own recent steps, oldest first, numbered from 1. Same lines as `build_request` in v0.1's `agent/sonnet.py`. */
export const recentLines = (memory: readonly Action[]): string =>
	memory.map((a, i) => `${i + 1}. ${a.control} ${a.amount ?? ""} - ${a.reason}`).join("\n");

/** Fills `{objective}` and `{recent}` in one pass, so a value that contains a placeholder is left alone. */
export function stepText(template: string, objective: string, memory: readonly Action[]): string {
	const values = { objective, recent: recentLines(memory) || "(none yet)" };
	return template.replace(/\{(objective|recent)\}/g, (_, key: keyof typeof values) => values[key]);
}
