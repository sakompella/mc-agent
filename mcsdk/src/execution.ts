import { readFileSync } from "node:fs";
import type { Hello, Scope } from "./client.ts";

/** What the runtime and the programs it starts in the sandbox say to each other: the REPL worker over its stdin and stdout, and a job's first line of stdout. Not part of `mcsdk`. */

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** A game action of this execution that has not resolved yet, and how long it has been waiting. */
export type ActionSummary = { kind: string; args: { [key: string]: Json }; runningMs: number };

/** The answer to one REPL evaluation. `result` is the value of its last expression, as JSON; the world it changed is not summarized. */
export type EvalResult = {
	ok: boolean;
	result: Json | null;
	logs: string[];
	error: null | { kind: "exception" | "timeout" | "cancelled" | "superseded" | "unserializable-result"; message: string };
	elapsedMs: number;
	activeActions: ActionSummary[];
};

/**
 * A line the runtime writes to the REPL worker's stdin: an evaluation of TypeScript, which takes control first if asked and hangs under the span `parent` in the trace;
 * or a release of an evaluation's control, which the worker answers once the broker did, so a worker that does not answer is stuck.
 */
export type ReplRequest = { eval: number; code: string; takeControl: boolean; parent: string | null } | { release: number };

/** The most of a program's source `hello` carries, in characters, as JSON. */
const MAX_SOURCE_JSON = 48_000;

const readSource = (path: string): string | null => {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
};

/** What a program says of itself: the span in `MCSDK_PARENT` (the bash command that started it), and the program bun runs and its source, unless the source is too long to send. */
const programHello = (): Hello => {
	const path = process.argv[1];
	const source = path === undefined ? null : readSource(path);
	const parent = process.env.MCSDK_PARENT;
	const hello: Hello = {};

	if (parent !== undefined && parent !== "") hello.parent = parent;

	if (path !== undefined) hello.program = { path, source: source !== null && JSON.stringify(source).length <= MAX_SOURCE_JSON ? source : null };

	return hello;
};

/** The connection an `mcsdk` call goes over, read at each call: the program's one. The REPL worker replaces `current` with the evaluation the calling code came from. */
export const executionScope = { current: (): Scope => ({ key: "", hello: programHello }) };

/** A line the REPL worker writes to stdout. Every other line on its stdout is output an evaluation wrote around `console`. */
export type ReplReply = { repl: "ready" } | { repl: "released"; release: number } | { repl: "result"; eval: number; result: Omit<EvalResult, "elapsedMs"> };

/** The first line a job writes to stdout: the exact source of the program it runs, read before any of it ran. */
export type SourceReport = { source: string };
