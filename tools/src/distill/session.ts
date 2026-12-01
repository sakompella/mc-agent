import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type EntryRecord, type Message, messageText } from "../../../sandbox/src/records.ts";
import { RUN_OVER } from "../../../sandbox/src/main-loop/prompts.ts";
import type { ToolDeclaration } from "./protocol.ts";

/** The main conversation of a programming agent run as the model saw it, compactions left out: its system prompt, its tools and its messages up to the post-run turn. */
export type Transcript = {
	readonly system: string;
	readonly tools: readonly ToolDeclaration[];
	/** Every message from the run's start, tool results right after their call, before the post-run event. */
	readonly messages: readonly Message[];
};

/** pi-durable leaves an assistant message that stopped so out of the context (`EXCLUDED_STOP_REASONS` in its `harness/context.js`). */
const EXCLUDED_STOP_REASONS = new Set(["aborted", "error", "deferred"]);

/** pi-durable's text for a call whose result the history does not have (`MISSING_RESULT_TEXT`). */
const MISSING_RESULT_TEXT = "Tool result unavailable: history ends before this call completed.";

const MAIN_CONVERSATION = "SELECT record FROM entries WHERE conversation_id = (SELECT min(id) FROM conversations WHERE owner_conversation_id IS NULL) ORDER BY id";

/** The main conversation's entries; none for a run without its store. */
export const mainEntries = (runDir: string): EntryRecord[] => {
	const path = join(runDir, "records", "session.sqlite");

	if (!existsSync(path)) return [];
	const db = new Database(path, { readonly: true });

	try {
		if (db.query("SELECT 1 FROM sqlite_master WHERE name = 'entries'").get() === null) return [];

		// SAFETY: pi-durable writes `record` as its own EntryRecord JSON, and this reader runs against the pi-durable version the sandbox pins.
		return db
			.query<{ record: string }, []>(MAIN_CONVERSATION)
			.all()
			.map((row) => JSON.parse(row.record) as EntryRecord);
	} finally {
		db.close();
	}
};

/** Each assistant message followed by its calls' results in call order, as pi-durable orders a context (`orderToolResults`), a missing result made as it makes one. */
export const orderToolResults = (messages: readonly Message[]): Message[] =>
	messages.flatMap((message, index): Message[] => {
		if (message.role === "toolResult") return [];

		if (message.role !== "assistant") return [message];
		const next = messages.slice(index + 1).findIndex((later) => later.role === "assistant");
		const results = messages.slice(index + 1, next < 0 ? undefined : index + 1 + next);

		return [
			message,
			...message.content.flatMap((part): Message[] => {
				if (part.type !== "toolCall") return [];
				const result = results.find((candidate) => candidate.role === "toolResult" && candidate.toolCallId === part.id);

				return [result ?? { role: "toolResult", toolCallId: part.id, toolName: part.name, content: [{ type: "text", text: MISSING_RESULT_TEXT }], isError: true, timestamp: message.timestamp }];
			}),
		];
	});

const isPostRun = (message: Message): boolean => message.role === "user" && messageText(message.content).endsWith(RUN_OVER);

/** The system prompt as pi-ai renders a system message: its content, then its sections, joined by blank lines (`getSystemMessageText`). */
const systemText = (message: Extract<Message, { role: "system" }>): string =>
	[messageText(message.content), ...Object.values(message.sections ?? {}).flatMap((text) => (text === null ? [] : [text]))].filter((part) => part.length > 0).join("\n\n");

/**
 * The run's main conversation in order, without its compactions: entries other than system, user, assistant and tool-result ones (summaries, the compact tool's
 * edits) are left out, and so are later system messages, which restate the first. Undefined for a run without a store or a system message.
 */
export const readTranscript = (runDir: string): Transcript | undefined => {
	const entries = mainEntries(runDir);
	const first = entries.flatMap((entry) => (entry.kind === "pi.system" ? (entry.model ?? []) : [])).find((message) => message.role === "system");

	if (first === undefined || first.role !== "system") return undefined;

	const all = entries
		.filter((entry) => entry.kind === "pi.user" || entry.kind === "pi.assistant" || entry.kind === "pi.tool-result")
		.flatMap((entry) => entry.model ?? [])
		.filter((message) => message.role !== "assistant" || !EXCLUDED_STOP_REASONS.has(message.stopReason));

	const end = all.findIndex(isPostRun);

	return { system: systemText(first), tools: first.toolsAdded ?? [], messages: orderToolResults(end < 0 ? all : all.slice(0, end)) };
};

/** What the trace says of a run's play: when each main turn started and how much was played by then, the deaths and the game actions, in ms since the epoch. */
export type Play = {
	readonly turns: readonly { readonly start: number; readonly playedMs: number; readonly latencyMs?: number; readonly failed?: boolean }[];
	readonly deaths: readonly number[];
	readonly actions: readonly number[];
	readonly said?: boolean;
};

type TraceLine = {
	readonly kind?: string;
	readonly name?: string;
	readonly parent?: string | null;
	readonly start?: string;
	readonly status?: string;
	readonly attrs?: { readonly playedMs?: number; readonly latencyMs?: number };
};

export const readPlay = (runDir: string): Play => {
	const path = join(runDir, "control", "trace.jsonl");

	const lines = existsSync(path)
		? readFileSync(path, "utf8")
				.split("\n")
				.flatMap((line): TraceLine[] => {
					try {
						// SAFETY: a trace line is the broker's JSON object; only the fields read below are used, each checked where it is read.
						return line.length === 0 ? [] : [JSON.parse(line) as TraceLine];
					} catch {
						return [];
					}
				})
		: [];

	const at = (line: TraceLine): number => Date.parse(line.start ?? "");

	return {
		turns: lines.flatMap((line) =>
			line.kind === "turn" && line.name === "main" && line.parent === null
				? [{ start: at(line), playedMs: line.attrs?.playedMs ?? 0, latencyMs: line.attrs?.latencyMs ?? 0, failed: line.status === "error" }]
				: [],
		),
		deaths: lines.flatMap((line) => (line.kind === "event" && line.name === "death" ? [at(line)] : [])),
		said: lines.some((line) => line.kind === "game-action" && line.name === "say"),
		actions: lines.flatMap((line) => (line.kind === "game-action" ? [at(line)] : [])),
	};
};

/** Play time by `at`: the played time of the newest main turn that started by then. */
export const playedAt = (play: Play, at: number): number => play.turns.findLast((turn) => turn.start <= at)?.playedMs ?? 0;

/** The play time each event states (`[17:36:08 UTC, 1:48:30 elapsed]`, `stamp` in the main loop's event text). */
const ELAPSED = /^\[\d\d:\d\d:\d\d UTC, (\d+):(\d\d):(\d\d) elapsed\]/;

/** The play time the newest event before message `at` states, in ms; 0 before any. For runs whose trace has no played time on its turns. */
export const statedPlayedMs = (messages: readonly Message[], at: number): number => {
	const stated = messages.slice(0, at).findLast((message) => message.role === "user" && ELAPSED.test(messageText(message.content)));
	const match = stated?.role === "user" ? ELAPSED.exec(messageText(stated.content)) : null;

	return match === null ? 0 : (Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])) * 1000;
};
