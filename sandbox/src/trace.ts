import { closeSync, constants, openSync, readFileSync, realpathSync, writeSync } from "node:fs";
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
	kind: Type.Union([Type.Literal("turn"), Type.Literal("tool-call"), Type.Literal("execution"), Type.Literal("model-call"), Type.Literal("game-action"), Type.Literal("observation"), Type.Literal("event"), Type.Literal("log"), Type.Literal("papercut"), Type.Literal("bash"), Type.Literal("phase")]),
	name: Type.String(),
	start: Type.String(),
	end: Type.Union([Type.String(), Type.Null()]),
	status: Type.Union([Type.Literal("ok"), Type.Literal("refused"), Type.Literal("error"), Type.Literal("unknown"), Type.Literal("interrupted")]),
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

/** A new span id, unique within the run. */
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
		write: (line) =>
			Result.try(() => void writeSync(fd.value, `${JSON.stringify(line)}\n`)).mapError(() => new TraceNotWritten({ message: "the trace file could not be written" })),
	});
};

/** The lines of a trace file, in the order they were written. */
export const readTraceFile = (path: string): TraceLine[] =>
	readFileSync(path, "utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => parseTraceLine(line).unwrap());
