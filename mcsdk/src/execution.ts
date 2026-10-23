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

/** A line the runtime writes to the REPL worker's stdin: an evaluation of TypeScript with the token of its own execution, or a check that the worker still answers. */
export type ReplRequest = { eval: number; token: string; code: string } | { ping: number };

/**
 * The token of the execution an `mcsdk` call acts as, read at each call: the launcher's `MCSDK_TOKEN`.
 * The REPL worker replaces `current` with the token of the evaluation the calling code came from.
 */
export const executionToken = { current: (): string => process.env.MCSDK_TOKEN ?? "" };

/** A line the REPL worker writes to stdout. Every other line on its stdout is output an evaluation wrote around `console`. */
export type ReplReply = { repl: "ready" } | { repl: "pong"; ping: number } | { repl: "result"; eval: number; result: Omit<EvalResult, "elapsedMs"> };

/** The first line a job writes to stdout: the exact source of the program it runs, read before any of it ran. */
export type SourceReport = { source: string };
