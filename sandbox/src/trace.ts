import { appendFileSync, closeSync, constants, openSync, readFileSync, realpathSync, truncateSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { Result, TaggedError } from "better-result";
import { type Static, Type } from "typebox";
import { isInside } from "./paths.ts";
import { recordParser } from "./record-parser.ts";

export type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

/** Any JSON value. A value `JSON.parse` made is JSON, so the check accepts anything. */
export const JsonValue = Type.Unsafe<Json>(Type.Unknown());

/** One line of a run's trace (#77): a finished span or a point event, with the ids that make the run one tree. */
export const TraceLine = Type.Object({
	run: Type.String(),
	execution: Type.Union([Type.String(), Type.Null()]),
	span: Type.String(),
	parent: Type.Union([Type.String(), Type.Null()]),
	kind: Type.Union([
		Type.Literal("turn"),
		Type.Literal("compaction"),
		Type.Literal("tool-call"),
		Type.Literal("execution"),
		Type.Literal("model-call"),
		Type.Literal("game-action"),
		Type.Literal("observation"),
		Type.Literal("event"),
		Type.Literal("log"),
		Type.Literal("papercut"),
		Type.Literal("bash"),
		Type.Literal("phase"),
	]),
	name: Type.String(),
	start: Type.String(),
	end: Type.Union([Type.String(), Type.Null()]),
	status: Type.Union([Type.Literal("ok"), Type.Literal("refused"), Type.Literal("error"), Type.Literal("unknown"), Type.Literal("interrupted"), Type.Literal("aborted")]),
	attrs: Type.Record(Type.String(), JsonValue),
});

export type TraceLine = Static<typeof TraceLine>;

export class TraceLineInvalid extends TaggedError("TraceLineInvalid")<{ message: string }> {}

/** A line of a finished or live run's trace. The line a live writer has not finished is invalid like any other. */
export const parseTraceLine = recordParser(TraceLine, TraceLineInvalid);

export class TraceNotOpened extends TaggedError("TraceNotOpened")<{ message: string }> {}

export class TraceNotWritten extends TaggedError("TraceNotWritten")<{ message: string }> {}

export type Trace = { write: (line: TraceLine) => Result<void, TraceNotWritten> };

export type TraceFile = Trace & { close: () => void };

export const spanId = (): string => crypto.randomUUID().replaceAll("-", "").slice(0, 16);

const APPEND_NOFOLLOW = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW;

/**
 * A trace that appends one JSON line per `TraceLine` to a file, mode 0600.
 * The file is opened once, without following a symlink, and written through that descriptor, so nothing that later replaces the path changes where lines go.
 * A trace file inside `workspace`, the one directory the container can write, is refused.
 */
export const openTraceFile = (path: string, workspace: string): Result<TraceFile, TraceNotOpened> => {
	const refuse = (why: string): Result<TraceFile, TraceNotOpened> => Result.err(new TraceNotOpened({ message: `trace file ${path} ${why}` }));
	const where = Result.try(() => ({ trace: join(realpathSync(dirname(resolve(path))), basename(path)), workspace: realpathSync(workspace) }));

	if (where.isErr()) return refuse(`or the workspace ${workspace} cannot be resolved`);

	if (isInside(where.value.workspace, where.value.trace)) return refuse(`is inside the workspace ${workspace}`);
	const fd = Result.try(() => openSync(path, APPEND_NOFOLLOW, 0o600));

	if (fd.isErr()) return refuse("cannot be opened for appending; a symlink is refused");

	return Result.ok({
		close: () => closeSync(fd.value),
		write: (line) => Result.try(() => void writeSync(fd.value, `${JSON.stringify(line)}\n`)).mapError(() => new TraceNotWritten({ message: "the trace file could not be written" })),
	});
};

/** Where a trace file's last whole line ends: past it is a line a crash cut short, or nothing. */
const wholeLinesEnd = (text: string): number => text.lastIndexOf("\n") + 1;

/** A trace file's lines. A last line with no newline after it that does not parse, cut short by a crash, is skipped with a warning; any other line that does not parse throws. */
export const readTraceFile = (path: string): TraceLine[] => {
	const text = readFileSync(path, "utf8");
	const end = wholeLinesEnd(text);

	const lines = text
		.slice(0, end)
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => parseTraceLine(line).unwrap());

	const tail = text.slice(end);

	if (tail === "") return lines;
	const last = parseTraceLine(tail);

	if (last.isOk()) return [...lines, last.value];
	console.error(`trace ${path}: its last line was cut short (${tail.length} characters); skipped`);

	return lines;
};

/** Ends a trace file on a whole line after a crash, so lines appended to it start on a line of their own: a last line cut short is cut off, one only missing its newline gets it. */
export const endTornLine = (path: string): void => {
	const text = readFileSync(path, "utf8");
	const end = wholeLinesEnd(text);

	if (end === text.length) return;

	if (parseTraceLine(text.slice(end)).isOk()) appendFileSync(path, "\n");
	else truncateSync(path, Buffer.byteLength(text.slice(0, end)));
};
