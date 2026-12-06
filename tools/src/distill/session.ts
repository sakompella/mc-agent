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

/** The post-run event's first sentence, which every version of it has kept while the rest of its text changed. */
const POST_RUN_OPENING = RUN_OVER.slice(0, RUN_OVER.indexOf(".") + 1);

/** An event's text without the time in front of it (`timed`). */
export const unstamped = (text: string): string => text.replace(/^\[[^\]]*\] /, "");

const isPostRun = (message: Message, postRunAt: number | undefined): boolean =>
	(message.role === "user" && unstamped(messageText(message.content)).startsWith(POST_RUN_OPENING)) || (postRunAt !== undefined && message.timestamp >= postRunAt);

/** The messages of play: those before the post-run event, or before the first message at or after `postRunAt`, when the trace says the post-run phase started. */
export const duringPlay = <T extends Message>(messages: readonly T[], postRunAt?: number): T[] => {
	const end = messages.findIndex((message) => isPostRun(message, postRunAt));

	return end < 0 ? [...messages] : messages.slice(0, end);
};

/** The system prompt as pi-ai renders a system message: its content, then its sections, joined by blank lines (`getSystemMessageText`). */
const systemText = (message: Extract<Message, { role: "system" }>): string =>
	[messageText(message.content), ...Object.values(message.sections ?? {}).flatMap((text) => (text === null ? [] : [text]))].filter((part) => part.length > 0).join("\n\n");

/**
 * The run's main conversation in order, without its compactions: entries other than system, user, assistant and tool-result ones (summaries, the compact tool's
 * edits) are left out, and so are later system messages, which restate the first. It ends before the post-run event, or before the first message at or after
 * `postRunAt`, when the trace says the post-run phase started. Undefined for a run without a store or a system message.
 */
export const readTranscript = (runDir: string, postRunAt?: number): Transcript | undefined => {
	const entries = mainEntries(runDir);
	const first = entries.flatMap((entry) => (entry.kind === "pi.system" ? (entry.model ?? []) : [])).find((message) => message.role === "system");

	if (first === undefined || first.role !== "system") return undefined;

	const all = entries
		.filter((entry) => entry.kind === "pi.user" || entry.kind === "pi.assistant" || entry.kind === "pi.tool-result")
		.flatMap((entry) => entry.model ?? [])
		.filter((message) => message.role !== "assistant" || !EXCLUDED_STOP_REASONS.has(message.stopReason));

	return { system: systemText(first), tools: first.toolsAdded ?? [], messages: orderToolResults(duringPlay(all, postRunAt)) };
};

/** A time span, in ms since the epoch: `[start, end]`. */
export type Span = readonly [start: number, end: number];

/**
 * What the trace says of a run's play: when each main turn started and how much was played by then, the deaths and the game actions, in ms since the epoch. A trace
 * that has them also says which game actions were productive (all but chat, and those that did not fail), when something of the agent's ran (`busy`: a bash
 * command, a program connected to the broker or a heartbeat it set, which keep the harness from nudging), and when the post-run phase started.
 */
export type Play = {
	readonly turns: readonly { readonly start: number; readonly playedMs: number; readonly latencyMs?: number; readonly failed?: boolean }[];
	readonly deaths: readonly number[];
	readonly actions: readonly number[];
	readonly said?: boolean;
	readonly productive?: readonly number[];
	readonly busy?: readonly Span[];
	readonly postRun?: number;
	/** Each chat line the agent's code said, when, and the start of the main turn whose call ran that code; undefined where the trace does not lead to one. */
	readonly says?: readonly Say[];
};

export type Say = { readonly text: string; readonly at: number; readonly turn: number | undefined };

/** A line of the broker's trace; only the fields the distill readers use. */
export type TraceLine = {
	readonly span?: string;
	readonly kind?: string;
	readonly name?: string;
	readonly parent?: string | null;
	readonly start?: string;
	/** Null or absent for a span the trace never closed (an interrupted execution). */
	readonly end?: string | null;
	readonly status?: string;
	readonly attrs?: {
		readonly playedMs?: number;
		readonly latencyMs?: number;
		readonly ms?: number;
		readonly every?: boolean;
		readonly id?: string;
		readonly heartbeat?: string;
		readonly text?: string;
	};
};

/** The run's trace lines in order; none for a run without a trace. */
export const readTrace = (runDir: string): TraceLine[] => {
	const path = join(runDir, "control", "trace.jsonl");

	return existsSync(path)
		? readFileSync(path, "utf8")
				.split("\n")
				.flatMap((line): TraceLine[] => {
					try {
						// SAFETY: a trace line is the broker's JSON object; only the fields read by the distill readers are used, each checked where it is read.
						return line.length === 0 ? [] : [JSON.parse(line) as TraceLine];
					} catch {
						return [];
					}
				})
		: [];
};

export const startOf = (line: TraceLine): number => Date.parse(line.start ?? "");

/** A span's end; one the trace never closed (no `end`, or a null one) lasted to the end of the run. */
export const spanEnd = (line: TraceLine): number => (line.end === undefined || line.end === null ? Number.POSITIVE_INFINITY : Date.parse(line.end));

/**
 * When something of the agent's ran, from the trace's bash and execution spans and every heartbeat it set, from when it was set for its `ms`, or until it was
 * cancelled when that came first. A recurring heartbeat (`every`) that was cancelled ran until the cancel, however many beats came before it. The harness nudges
 * only at a stop with none of these, and a run's idle tail ends at the last of them (`idleTail`).
 */
export const busySpans = (lines: readonly TraceLine[]): Span[] => {
	const cancelled = new Map(
		lines.flatMap((line) => (line.kind === "event" && line.name === "heartbeat.cancel" && line.attrs?.heartbeat !== undefined ? [[line.attrs.heartbeat, startOf(line)] as const] : [])),
	);

	return lines.flatMap((line): Span[] => {
		if (line.kind === "bash" || line.kind === "execution") return [[startOf(line), spanEnd(line)]];

		if (line.kind !== "event" || line.name !== "heartbeat") return [];
		const due = startOf(line) + (line.attrs?.ms ?? 0);
		const cancel = cancelled.get(line.attrs?.id ?? "");

		return [[startOf(line), line.attrs?.every === true && cancel !== undefined ? cancel : Math.min(due, cancel ?? Number.POSITIVE_INFINITY)]];
	});
};

/** The main turn a span descends from, through its execution, bash and tool-call spans; undefined for one that leads to none. */
const mainTurnOf = (line: TraceLine, bySpan: ReadonlyMap<string, TraceLine>): TraceLine | undefined => {
	const seen = new Set<TraceLine>();

	for (let at: TraceLine | undefined = line; at !== undefined && !seen.has(at); at = at.parent === null || at.parent === undefined ? undefined : bySpan.get(at.parent)) {
		if (at.kind === "turn" && at.name === "main" && at.parent === null) return at;
		seen.add(at);
	}

	return undefined;
};

/** The chat lines the agent's code said (`say` game actions), each with the start of the main turn that ran it. */
const saysOf = (lines: readonly TraceLine[]): Say[] => {
	const bySpan = new Map(lines.flatMap((line) => (line.span === undefined ? [] : [[line.span, line] as const])));

	return lines.flatMap((line) => {
		if (line.kind !== "game-action" || line.name !== "say" || line.attrs?.text === undefined) return [];
		const turn = mainTurnOf(line, bySpan);

		return [{ text: line.attrs.text, at: startOf(line), turn: turn === undefined ? undefined : startOf(turn) }];
	});
};

export const readPlay = (runDir: string): Play => {
	const lines = readTrace(runDir);
	const busy = busySpans(lines);
	const postRun = lines.find((line) => line.kind === "phase" && line.name === "post-run");

	return {
		turns: lines.flatMap((line) =>
			line.kind === "turn" && line.name === "main" && line.parent === null
				? [{ start: startOf(line), playedMs: line.attrs?.playedMs ?? 0, latencyMs: line.attrs?.latencyMs ?? 0, failed: line.status === "error" }]
				: [],
		),
		deaths: lines.flatMap((line) => (line.kind === "event" && line.name === "death" ? [startOf(line)] : [])),
		said: lines.some((line) => line.kind === "game-action" && line.name === "say"),
		actions: lines.flatMap((line) => (line.kind === "game-action" ? [startOf(line)] : [])),
		productive: lines.flatMap((line) => (line.kind === "game-action" && line.name !== "say" && line.status !== "error" ? [startOf(line)] : [])),
		busy: busy.length > 0 ? busy : undefined,
		postRun: postRun === undefined ? undefined : startOf(postRun),
		says: saysOf(lines),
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
