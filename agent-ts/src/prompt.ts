import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./bridge.ts";

/** The prompt files, shared with the other harness. See `prompts/README.md`. */
export const PROMPTS_DIR = join(REPO_ROOT, "prompts");

/** `system` is sent as it is. `step` is the template of the user text, with the placeholders `{objective}`, `{recent}` and `{notes}`. */
export type Prompts = { system: string; step: string };

/** A variant is `system.md` and `step.md` (`v01`), or `system_NAME.md` and `step_NAME.md`. */
const fileOf = (kind: "system" | "step", variant: string): string => (variant === "v01" ? `${kind}.md` : `${kind}_${variant}.md`);

/** The two files a variant reads, by name. */
export const promptFileNames = (variant: string): string[] => [fileOf("system", variant), fileOf("step", variant)];

/** Reads like the Python loader: UTF-8, trailing newlines removed, nothing else trimmed. */
const readPromptFile = (path: string): string => readFileSync(path, "utf8").replace(/\n+$/, "");

export function loadPrompts(dir: string = PROMPTS_DIR, variant = "v01"): Prompts {
	return { system: readPromptFile(join(dir, fileOf("system", variant))), step: readPromptFile(join(dir, fileOf("step", variant))) };
}

/** One remembered step, as it appears in the next requests. */
export type Remembered = { control: string; amount: number | null; reason: string };

export const MEMORY_STEPS = 5;

const NOTHING_YET = "(none yet)";

const recentLines = (memory: readonly Remembered[]): string =>
	memory.map((step, i) => `${i + 1}. ${step.control} ${step.amount ?? ""} - ${step.reason}`).join("\n");

/** The user text of one step: the template filled in one pass, then the owner's messages, if any. */
export function stepText(prompts: Prompts, objective: string, memory: readonly Remembered[], owner: readonly string[] = []): string {
	const values = { objective, recent: recentLines(memory) || NOTHING_YET, notes: NOTHING_YET };
	const text = prompts.step.replace(/\{(objective|recent|notes)\}/g, (_, key: keyof typeof values) => values[key]);
	return [text, ...owner].join("\n");
}
