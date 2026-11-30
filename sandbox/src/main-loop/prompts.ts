import { objectiveText } from "../compaction.ts";
import { WIKI_POINTER } from "../knowledge.ts";
import type { JsonSchema } from "../models/structured-output.ts";
import type { Team } from "../team.ts";

/** The first message of a task child, fresh or forked. */
export const subagentTask = (prompt: string): string => `You are a subagent with task '${prompt}'`;

/** Seconds as the prompt says them, in hours, minutes and seconds: "8 hours", "1 hour 30 minutes", "45 seconds". */
export const duration = (seconds: number): string => {
	const parts: [number, string][] = [
		[Math.floor(seconds / 3600), "hour"],
		[Math.floor((seconds % 3600) / 60), "minute"],
		[seconds % 60, "second"],
	];

	return parts.flatMap(([count, unit]) => (count === 0 ? [] : [`${count} ${unit}${count === 1 ? "" : "s"}`])).join(" ");
};

/** The folders a run may have beyond its workspace: the game wiki at /work/wiki and the library at /library. */
export type RunFolders = { wiki?: boolean; library?: boolean };

/**
 * The paragraphs of the system prompt, the main conversation's and a fresh task child's alike: the player, the sandbox, the workspace, the wiki and the library when the run has them
 * (facts, not advice: ADR-0050, ADR-0051), what to do with an objective out of reach (the user, 2026-11-22; with a library it also says that what the agent learns and writes in /work/skills carries over), the SDK, the messages and `papercut`.
 */
const sandboxParagraphs = (player: string | null, folders: RunFolders): string[] => [
	`You are a player in Minecraft${player === null ? "" : `, named ${player}`}. You act in the game by writing and running TypeScript. You act in a sandbox you own with no internet access.`,
	`Your workspace is /work, and what you write there stays for the whole run. Your programs go in /work/code and run with \`bun run\`. \`tsc\` checks their types. /work/code starts with example programs. /work/docs starts with the SDK's README.md, which lists them at its top.${folders.wiki === true ? ` ${WIKI_POINTER}` : ""}`,
	...(folders.library === true
		? [
				"/library is a read-only folder of notes and programs kept from earlier runs; /library/README.md lists them. /work/skills and /work/notes are kept for your later runs: save programs worth reusing in /work/skills, each with a header saying what it does, how to call it and what it returns, and lessons in /work/notes.",
			]
		: []),
	`If the objective is out of reach, get as far toward it as you can${folders.library === true ? "; what you learn and the programs you write in /work/skills can carry over to later runs" : ""}.`,
	'To act in the game, use `import { mcsdk } from "mcsdk"`. Its source and doc comments are at /node_modules/mcsdk.',
	"Messages arrive while you work. Each starts with the UTC time it happened and the play time elapsed. /work/docs/HARNESS.md says how turns, bash commands and messages work.",
	"If something in the SDK or the harness gets in your way, report it with `papercut` (`papercut -h` shows how).",
];

/**
 * The system prompt: what the agent can do, and nothing on how to do it well (ADR-0042). It says the run's rules, that no one answers during it or reads the
 * replies, and its end, at the time limit or when the objective is met; the objective and the time limit are in the first message (`runStarted`). Its advice is to start
 * experimenting right away (the user, 2026-10-28) and to use subagents through the task tool (the user, 2026-11-15). It names the sandbox, the workspace, the SDK,
 * the messages and the `papercut` command, and points at the docs, and at the wiki and the library when the run has them; the tools describe themselves.
 */
export const systemPrompt = (player: string | null, team?: Pick<Team, "roster">, folders: RunFolders = {}): string => {
	const [first, ...rest] = sandboxParagraphs(player, folders);

	const silence =
		team === undefined
			? "No one answers questions or gives directions during the run, and no one reads your replies; only your tool calls act."
			: `No one outside your team answers questions or gives directions during the run, and no one reads your replies; only your tool calls act. You are one of ${team.roster.length} players on one team; your teammates are named in /work/docs/HARNESS.md, and they read what you say in the game's chat.`;

	return [
		first,
		`${silence} The run ends at its time limit or when the objective is met. Start experimenting right away. Each of your turns can take a while to come back, so make each one count: write complete programs that run for minutes, handle what can go wrong (mobs, low health, getting stuck, a full inventory) and report back with mcsdk.core.notify, rather than taking many small steps. You are able to use subagents with the task tool as you need, to parallelize work and to minimize what ends up in your context window.`,
		...rest,
	].join("\n\n");
};

/** A fresh task child's system prompt: the main one without the run's rules and advice, as the child works on its task, not on the run's objective. */
export const subagentPrompt = (player: string | null, folders: RunFolders = {}): string => sandboxParagraphs(player, folders).join("\n\n");

/** The first event of a run, which starts its first turn: the objective and the time limit, `seconds` of play. */
export const runStarted = (objective: string, seconds: number): string => `${objectiveText(objective)}\n\nThe run has started. Its time limit is ${duration(seconds)} of play.`;

/**
 * The first event of a continued run, in place of `runStarted`: the objective, the run stopped, `why`, and goes on with `leftSeconds` of play left in a new
 * conversation that starts from `transcript`.
 */
export const runContinued = (objective: string, leftSeconds: number, why: string, transcript: string): string =>
	`${objectiveText(objective)}\n\nThe run continues after it stopped (${why}). It is the same run, with ${duration(leftSeconds)} of play left. The player and the world are as they were at the stop. /work is as it was, but nothing of yours runs: every process was ended, bash ids start again from 1, and the earlier bash logs are gone. Your conversation before the stop, as far as it is kept, follows.\n\n<earlier-conversation>\n${transcript}\n</earlier-conversation>`;

/** The one event of the post-run turn. */
export const RUN_OVER =
	"The run is over, and game input is closed. Files and bash still work. If the SDK, the tools or the docs got in your way, file each problem with papercut. Then leave things better for your later runs: /work/skills and /work/notes are kept for them. Fix or add programs in /work/skills, each starting with a header comment that says what it does, how to call it and what it returns. Write short lessons in /work/notes/NAME.md: what happened, with times, and what to do differently. Then write extensively about how you felt about the run.";

/** What a nudge ends with: the agent's text about stopping is read only after the run. */
const NUDGE_CLOSE = "Text you write about stopping is read only after the run, not during it: say it once, then get back to work.";

/** A nudge at a stop of the run, with `leftMs` of the run's time left and the `facts` the player could see. */
export const stopNudge = (leftMs: number, facts: readonly string[]): string =>
	[`The run is still going: ${duration(Math.ceil(leftMs / 1000))} left. Nothing of yours is running.`, ...facts, NUDGE_CLOSE].join("\n");

/** The message that asks the model to compact, at `tokens` of context. */
export const compactNudge = (tokens: number): string => `Context is ${tokens.toLocaleString("en-US")} tokens; compact it with the compact tool.`;

/** A fork's one message: its task, and how to answer it, as text or as JSON that fits the task's `schema`. */
export const forkPrompt = (task: string, schema: JsonSchema | undefined): string =>
	`${task}\nReturn your final answer with fork_answer${schema === undefined ? ", as text." : `, as JSON that fits this JSON Schema: ${JSON.stringify(schema)}`}`;
