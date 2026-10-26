import { closeSync, constants, openSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { Result, TaggedError } from "better-result";
import { isInside } from "./paths.ts";

export type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

/** One line of a run's trace (#77): a finished span or a point event, with the ids that make the run one tree. */
export type TraceLine = {
	run: string;
	execution: string | null;
	span: string;
	parent: string | null;
	kind: "turn" | "tool-call" | "execution" | "model-call" | "game-action" | "observation" | "event" | "log" | "papercut" | "bash" | "phase";
	name: string;
	start: string;
	end: string | null;
	status: "ok" | "refused" | "error" | "unknown" | "interrupted";
	attrs: Record<string, Json>;
};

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
		.map((line) => JSON.parse(line));
