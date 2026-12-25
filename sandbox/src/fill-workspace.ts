import type { HelperRead } from "../../mcsdk/src/public.ts";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AiConfig } from "./ai-config.ts";
import { helperReadsFact } from "./helper-reads.ts";
import { FRAMES_OFF_DOC, NO_IMAGE_INPUT_DOC } from "./frames.ts";
import { CODE_DIR, KNOWLEDGE_DIR, WIKI_DIR, WIKI_POINTER } from "./knowledge.ts";
import { SDK_SOURCE } from "./run-sdk.ts";
import type { NudgePacing } from "./stops.ts";
import type { Team } from "./team.ts";

/** The example programs `/work/code` starts with, and the package and compiler settings it is run and checked under. */
/** The example in `code-template` that calls `mcsdk.bot`, left out of a workspace whose run has `mcsdk.bot` off. */
const BOT_EXAMPLE = "mine.ts";

const CODE_TEMPLATE = resolve(import.meta.dir, "..", "code-template");

/** The harness's own doc for the agent, which `/work/docs` starts with beside the SDK's readme. */
const HARNESS_DOC = resolve(import.meta.dir, "..", "agent-docs", "HARNESS.md");

/** The harness doc's section on the `compact` tool, for a run whose compaction is `shelley`. */
const HARNESS_COMPACT_DOC = resolve(import.meta.dir, "..", "agent-docs", "HARNESS-compact.md");

const HARNESS_ACT_DOC = resolve(import.meta.dir, "..", "agent-docs", "HARNESS-act.md");

/** The harness doc's section on the team's messages and shared folder, for a run that has a team. */
const HARNESS_TEAM_DOC = resolve(import.meta.dir, "..", "agent-docs", "HARNESS-team.md");

/** The workspace folders the agent leaves programs and notes in for its later runs, which the library keeps after every run (ADR-0050): `/work/skills` and `/work/notes`. */
const KEPT_DIRS = ["skills", "notes"] as const;

/** The harness doc's section on `/library`, for a run that has a library snapshot (ADR-0050). */
const HARNESS_LIBRARY_DOC = resolve(import.meta.dir, "..", "agent-docs", "HARNESS-library.md");

/** The model aliases of `mcsdk.ai.generate` and of `mcsdk.ai.decide` (those on the TypeSafe decisions route), as the harness doc says them. */
const aliasesFact = (aliases: AiConfig["aliases"]): string => {
	const named = (decides: boolean) =>
		Object.entries(aliases)
			.filter(([, alias]) => (alias.route === "typesafeai") === decides)
			.map(([name]) => name)
			.join(", ") || "none";

	const textOnly = Object.entries(aliases)
		.filter(([, alias]) => alias.imageInput === false)
		.map(([name]) => name);

	const noImages = textOnly.length === 0 ? "" : ` These take no image input, so a call to them with \`images\` is refused: ${textOnly.join(", ")}.`;

	return `The model aliases for \`mcsdk.ai.generate\` are: ${named(false)}. For \`mcsdk.ai.decide\`: ${named(true)}.${noImages}`;
};

/**
 * Fills the workspace after seeding: the SDK's readme and the harness doc, with the run's helper reads, its model aliases, whether it has frames off or a main model (`mainModel`, an alias) without image input, whether it has the state dump or `mcsdk.bot` off, whether it has the `act` tool, whether the agent
 * compacts its own context, its team and whether it has a library snapshot at `/library`, in `docs`; the `skills` and `notes` folders, and the example programs in `code` unless a seed gave one.
 */
export const fillWorkspace = (
	workspace: string,
	reads: readonly HelperRead[],
	aliases: AiConfig["aliases"],
	mainModel: string | null,
	stateDump: boolean,
	compacting: boolean,
	porcelain: boolean,
	frames: boolean,
	bashWaitMs: number,
	pacing: NudgePacing | undefined,
	act: boolean,
	team: Team | undefined,
	library: boolean,
): void => {
	const hasWiki = existsSync(join(workspace, WIKI_DIR));
	const readme = readFileSync(join(SDK_SOURCE, "README.md"), "utf8");

	writeFileSync(join(workspace, KNOWLEDGE_DIR, "README.md"), hasWiki ? readme.replace("\n## ", `\n${WIKI_POINTER}\n\n## `) : readme);
	const stateOff = stateDump ? "" : "\n## State\n\nThis run has the state lines off: bash answers and messages end with no state lines.\n";
	const botOff = porcelain ? "" : "\n## `mcsdk.bot`\n\nThis run has `mcsdk.bot` off: `mcsdk` has no `bot`, and the README's `mcsdk.bot` section does not apply.\n";
	const framesDoc = !frames ? FRAMES_OFF_DOC : mainModel !== null && aliases[mainModel]?.imageInput === false ? NO_IMAGE_INPUT_DOC : null;
	const framesOff = framesDoc === null ? "" : `\n## Frames\n\n${framesDoc}\n`;
	const actDoc = act ? `\n${readFileSync(HARNESS_ACT_DOC, "utf8")}` : "";
	const compact = compacting ? `\n${readFileSync(HARNESS_COMPACT_DOC, "utf8")}` : "";

	const teamDoc = team === undefined ? "" : `\n${readFileSync(HARNESS_TEAM_DOC, "utf8")}\nThe team: ${team.roster.map(({ name }) => `${name}${name === team.player ? " (you)" : ""}`).join(", ")}.\n`;

	const libraryDoc = library ? `\n${readFileSync(HARNESS_LIBRARY_DOC, "utf8")}` : "";
	const bashWait = `\n## bash wait\n\nIn this run a bash call waits up to ${bashWaitMs / 1000} seconds for its command.\n`;

	const paced =
		pacing === undefined
			? ""
			: `\n## Nudge pacing\n\nIn this run, once your last ${pacing.after} turns in a row made no tool call, the message at a stop comes only after the stop has lasted ${pacing.waitMs / 1000} seconds; anything that arrives sooner starts your turn instead.\n`;

	writeFileSync(
		join(workspace, KNOWLEDGE_DIR, "HARNESS.md"),
		`${readFileSync(HARNESS_DOC, "utf8")}\n## Helper reads\n\n${helperReadsFact(reads)}\n\n## Model aliases\n\n${aliasesFact(aliases)}\n${bashWait}${paced}${stateOff}${botOff}${framesOff}${actDoc}${compact}${teamDoc}${libraryDoc}`,
	);

	for (const dir of KEPT_DIRS) mkdirSync(join(workspace, dir), { recursive: true });

	if (existsSync(join(workspace, CODE_DIR))) return;
	cpSync(CODE_TEMPLATE, join(workspace, CODE_DIR), { recursive: true });

	if (!porcelain) rmSync(join(workspace, CODE_DIR, BOT_EXAMPLE));
};
