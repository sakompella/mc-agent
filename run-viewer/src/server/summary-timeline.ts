import { fieldOf, isFields, type Json } from "@lamo/core/json";
import { pythonDumps } from "@lamo/core/python-json";
import { pythonLength, pythonStr, splitLines } from "@lamo/core/python-text";
import { Match, Predicate } from "effect";
import type { Moment, Run, ToolMoment } from "../wire.ts";
import { clip, truthy } from "./python.ts";
import { unifiedDiff } from "./unified-diff.ts";

/**
 * The run's activity as the summaries read it (`summaries.ts`): entries, each at the time the records first hold it, the complicated calls and the story windows.
 * A call is complicated when its code has `CALL_LINES` lines or `CALL_CHARS` characters; its line is asked for once its result is in.
 * Story windows close at a natural boundary (a bash command's end, an event, `STORY_TURNS` model turns), no sooner than `STORY_MIN_MS` after the last one and no later than `STORY_MAX_MS` after their first activity.
 */

const CALL_LINES = 4;

const CALL_CHARS = 240;

const STORY_TURNS = 8;

const STORY_MIN_MS = 60_000;

const STORY_MAX_MS = 180_000;

const EVIDENCE_CHARS = 24_000;

interface Entry {
	readonly at: number;
	readonly text: string;
	readonly boundary: boolean;
}

const entry = (at: number, text: string, boundary = false): Entry => ({ at, text, boundary });

export interface Window {
	readonly start: number;
	readonly end: number;
}

/** A complicated tool call: its id, when its result came back, and what its line is written from. */
interface Call {
	readonly id: string;
	readonly at: number;
	readonly evidence: string;
}

/** What the summaries are made from. `settled` is the time up to which the records are complete: the run's end once it stopped, else the newest moment of the conversation. */
export interface Timeline {
	readonly startedAt: number;
	readonly entries: ReadonlyArray<Entry>;
	readonly calls: ReadonlyArray<Call>;
	readonly turns: ReadonlyArray<number>;
	readonly settled: number;
	readonly stopped: boolean;
}

const clock = (ms: number): string => {
	const seconds = Math.max(0, Math.floor(ms / 1000));

	return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

const KEEP_ENDS = { keepEnds: true };

const diff = (path: string, before: string, after: string): string => unifiedDiff(splitLines(before, KEEP_ENDS), splitLines(after, KEEP_ENDS), `${path} before`, `${path} after`, 2);

const editsOf = (args: Json): ReadonlyArray<Json> => {
	const edits = fieldOf(args, "edits");

	return truthy(edits) ? (Array.isArray(edits) ? edits : [edits ?? null]) : [args];
};

const apply = (content: string | undefined, edits: ReadonlyArray<Json>): string | undefined => {
	let text = content;

	for (const edit of edits) {
		const [old, now] = [fieldOf(edit, "oldText"), fieldOf(edit, "newText")];

		if (text === undefined || !Predicate.isString(old) || !Predicate.isString(now) || !text.includes(old)) return undefined;
		const at = text.indexOf(old);
		text = text.slice(0, at) + now + text.slice(at + old.length);
	}

	return text;
};

/** The code a call carries: a command, a program, a file's content or an edit's replacements. */
export const codeOf = (tool: ToolMoment): string | undefined => {
	if (tool.name === "edit")
		return editsOf(tool.args)
			.flatMap((edit) => (isFields(edit) ? [`${pythonStr(edit["oldText"])}\n${pythonStr(edit["newText"])}`] : []))
			.join("\n");

	return [fieldOf(tool.args, "command"), fieldOf(tool.args, "content")].find(Predicate.isString);
};

export const complicated = (tool: ToolMoment): boolean => {
	const code = codeOf(tool);

	return code !== undefined && (code.split("\n").length >= CALL_LINES || pythonLength(code) >= CALL_CHARS);
};

/** A write or edit, as a diff against the file as the run last wrote it when it wrote it before. */
const fileEntry = (at: number, tool: ToolMoment, files: Map<string, string>): Entry => {
	const path = pythonStr(fieldOf(tool.args, "path") ?? "");
	const before = files.get(path);
	const edits = editsOf(tool.args);
	const after = tool.name === "write" ? pythonStr(fieldOf(tool.args, "content") ?? "") : apply(before, edits);
	const failed = tool.ok ? "" : ` (failed: ${clip(tool.result, 300)})`;

	if (after === undefined) {
		const changes = edits.map((edit) => `- ${clip(pythonStr(fieldOf(edit, "oldText") ?? null), 800)}\n+ ${clip(pythonStr(fieldOf(edit, "newText") ?? null), 800)}`).join("\n");

		return entry(at, `edited ${path}${failed}, replacing:\n${changes}`);
	}

	if (tool.ok) files.set(path, after);

	return entry(at, before === undefined ? `wrote ${path}${failed}:\n${clip(after, 6000)}` : `changed ${path}${failed}:\n${clip(diff(path, before, after), 6000)}`);
};

const toolEntry = (tool: ToolMoment, files: Map<string, string>): Entry | undefined => {
	const { end: at, name, args } = tool;

	if (name === "parallel") return undefined;

	if (name === "write" || name === "edit") return fileEntry(at, tool, files);
	const status = tool.ok ? "" : " (error)";
	const code = codeOf(tool);

	if (code !== undefined) return entry(at, `ran ${name}${status}:\n${clip(code, 3000)}\n-> ${clip(tool.result, 800)}`);

	if (name === "read") return entry(at, `read${status} ${pythonStr(fieldOf(args, "path") ?? "")}: ${clip(tool.result, 300)}`);

	return entry(at, `called ${name}${status} ${clip(pythonDumps(args), 600)}\n-> ${clip(tool.result, 400)}`);
};

const readAt = (moment: Moment): number => (moment.kind === "tool" ? moment.end || moment.at : moment.at);

/** What `timeline` gathers while it reads the moments in order. */
interface Reading {
	readonly files: Map<string, string>;
	readonly entries: Array<Entry>;
	readonly calls: Array<Call>;
	readonly turns: Array<number>;
	readonly conversation: Array<number>;
	thought: string;
}

const nothing = () => (): void => {};

/** What each kind of moment adds to the timeline. */
const read = Match.type<Moment>().pipe(
	Match.discriminatorsExhaustive("kind")({
		event: (m) => (r: Reading) => {
			r.conversation.push(m.at);
			r.entries.push(entry(m.at, `event: ${clip(m.text, 800)}`, true));
		},
		words: (m) => (r: Reading) => {
			r.conversation.push(m.at);
			r.thought = [m.thinking && `agent thought: ${clip(m.thinking, 1200)}`, m.text && `agent said: ${clip(m.text, 1200)}`].filter((part) => part !== "").join("\n");
			r.entries.push(entry(m.at, r.thought));
		},
		tool: (m) => (r: Reading) => {
			r.conversation.push(m.at);
			const found = toolEntry(m, r.files);

			if (found === undefined) return;
			r.entries.push(found);

			if (complicated(m)) r.calls.push({ id: m.id, at: found.at, evidence: r.thought ? `${r.thought}\n\n${found.text}` : found.text });
		},
		look: (m) => (r: Reading) => {
			r.entries.push(entry(m.at, `looked at an image (${m.via} ${m.label})`));
		},
		execution: (m) => (r: Reading) => {
			const program = m.program || m.execution;
			const via = m.bash === null ? "" : ` by bash ${m.bash}`;
			r.entries.push(entry(m.at, `program ${program} started${via}`));

			if (m.end !== null) {
				const source = m.source === null || r.files.has(program) ? "" : `, its source:\n${clip(m.source, 3000)}`;
				r.entries.push(entry(m.end, `program ${program} ended${source}`));
			}
		},
		bash: (m) => (r: Reading) => {
			if (m.end !== null) r.entries.push(entry(m.end, `bash ${m.id} ended: ${pythonStr(m.status)}`, true));
		},
		llm: (m) => (r: Reading) => {
			r.entries.push(entry(m.end, `code asked ${m.name}: ${clip(m.prompt ?? "", 600)}\n-> ${clip(m.answer || m.status, 400)}`));
		},
		log: (m) => (r: Reading) => {
			r.entries.push(entry(m.at, `program log ${m.level} ${m.event} ${clip(pythonDumps(m.fields), 300)}`));
		},
		turn: (m) => (r: Reading) => {
			r.turns.push(m.end);
		},
		frame: nothing,
		client: nothing,
		compaction: nothing,
	}),
);

/** Each moment the summaries read, at the time the records first hold it: a tool call when its result came back, a program when it started and when it ended. Frames, client frames and the evaluator are never read. */
export const timeline = (run: Run): Timeline => {
	const r: Reading = { files: new Map(), entries: [], calls: [], turns: [], conversation: [], thought: "" };

	for (const m of run.moments.toSorted((a, b) => readAt(a) - readAt(b))) read(m)(r);

	const { entries, calls, turns, conversation } = r;
	entries.sort((a, b) => a.at - b.at);
	const stopped = run.status !== "running";
	const last = [...entries.map((one) => one.at), ...turns].reduce((most, at) => Math.max(most, at), run.startedAt);
	const newest = conversation.length === 0 ? run.startedAt : conversation.reduce((most, at) => Math.max(most, at), Number.NEGATIVE_INFINITY);
	const settled = stopped ? Math.max(run.endedAt || last, last) : newest;

	return { startedAt: run.startedAt, entries, calls, turns: turns.toSorted((a, b) => a - b), settled, stopped };
};

/**
 * After `previous`, each window starts at its first activity and closes at its first boundary, but not before `STORY_MIN_MS` after the previous close nor after `STORY_MAX_MS` from its start;
 * a boundary is a bash command's end, an event, or the end of the `STORY_TURNS`th model turn in the window. The last closes with the run.
 */
export const storyWindows = (line: Timeline, from: number): ReadonlyArray<Window> => {
	const natural = line.entries.filter((one) => one.boundary).map((one) => one.at);
	const windows: Array<Window> = [];
	let previous = from;

	for (;;) {
		const first = line.entries.find((one) => one.at > previous)?.at;

		if (first === undefined) break;
		const turns = line.turns.filter((at) => at > previous);
		const bounds = [...natural, ...turns.slice(STORY_TURNS - 1, STORY_TURNS)].toSorted((a, b) => a - b);
		const boundary = bounds.find((at) => at > first);
		let end = boundary === undefined ? first + STORY_MAX_MS : Math.min(Math.max(boundary, previous + STORY_MIN_MS), first + STORY_MAX_MS);

		if (line.stopped) end = Math.min(end, line.settled);

		if (end > line.settled) break;
		windows.push({ start: previous, end });
		previous = end;
	}

	return windows;
};

const inside = (line: Timeline, window: Window): ReadonlyArray<Entry> => line.entries.filter((one) => window.start < one.at && one.at <= window.end);

export const evidence = (line: Timeline, window: Window): string =>
	clip(
		inside(line, window)
			.filter((one) => one.text !== "")
			.map((one) => `[${clock(one.at - line.startedAt)}] ${one.text}`)
			.join("\n\n"),
		EVIDENCE_CHARS,
	);
