import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { format } from "node:util";
import vm from "node:vm";
import { actionsInFlight, releaseFor } from "./client.ts";
import { type EvalResult, executionScope, type Json, type ReplReply, type ReplRequest } from "./execution.ts";
import { mcsdk } from "./index.ts";

/**
 * The REPL in the sandbox: `bun run repl-worker.ts WORKSPACE`. It reads one `ReplRequest` per line on stdin and writes one `ReplReply` per line on stdout.
 * Each evaluation is TypeScript run at the top level of this one process, so what it declares stays for the next; `await` and `import` work, and imports resolve as from a file in WORKSPACE.
 * Each evaluation acts as its own execution, over a connection of its own, and so does everything its code starts. It takes control first when asked, and lets go of it when the runtime releases it.
 * Evaluations are not queued: a new one starts at once beside any still running. Output goes to the evaluation whose code wrote it, and is dropped once that one was answered; output from outside any evaluation goes to the newest.
 */
const [workspace = "/work"] = process.argv.slice(2);

/** The most lines of output one evaluation keeps. */
const MAX_LOG_LINES = 1000;

const transpiler = new Bun.Transpiler({ loader: "ts", replMode: true });

/** The evaluation the running code belongs to, for everything its code starts, timers and promises included. */
const evaluationScope = new AsyncLocalStorage<{ eval: number; parent: string | null }>();

executionScope.current = () => {
	const scope = evaluationScope.getStore();

	return { key: String(scope?.eval ?? 0), hello: () => (scope?.parent === null || scope?.parent === undefined ? {} : { parent: scope.parent }) };
};

const logs = new Map<number, string[]>();

let newest = 0;

const send = (reply: ReplReply): void => void process.stdout.write(`${JSON.stringify(reply)}\n`);

const keep = (text: string, evaluation = evaluationScope.getStore()?.eval ?? newest): void => {
	const lines = logs.get(evaluation);

	if (lines !== undefined && lines.length < MAX_LOG_LINES) lines.push(text);
};

for (const method of ["log", "info", "warn", "error", "debug"] as const) console[method] = (...parts) => keep(format(...parts));

process.on("uncaughtException", (error) => keep(`uncaught: ${Bun.inspect(error)}`));

process.on("unhandledRejection", (error) => keep(`unhandled rejection: ${Bun.inspect(error)}`));

/** `value` as JSON, or null when JSON cannot hold it (a function, a symbol, a BigInt, a cycle). `undefined` is JSON null. */
const asJson = (value: Json | undefined): { json: Json } | null => {
	if (value === undefined) return { json: null };

	try {
		const text = JSON.stringify(value);

		return text === undefined ? null : { json: JSON.parse(text) };
	} catch {
		return null;
	}
};

/** What went wrong, with the stack down to the evaluation's own frames and none of this worker's. */
const withoutOurFrames = (text: string): string => {
	const ours = text.indexOf("\n    at runInThisContext");

	return ours === -1 ? text : text.slice(0, ours);
};

const evaluate = async (n: number, code: string, takeControl: boolean): Promise<void> => {
	newest = n;
	logs.set(n, []);

	const reply = (result: Omit<EvalResult, "elapsedMs" | "logs" | "activeActions">): void => {
		send({ repl: "result", eval: n, result: { ...result, logs: logs.get(n) ?? [], activeActions: actionsInFlight(mcsdk) } });
		logs.delete(n);
	};

	const taken = takeControl ? await mcsdk.core.takeControl() : null;

	if (taken !== null && !taken.ok) return reply({ ok: false, result: null, error: { kind: "exception", message: `the evaluation could not take control: ${taken.error.kind}` } });

	try {
		// SAFETY: Bun's REPL transform wraps a final expression in { value }; a final statement can resolve to undefined.
		const completion = (await vm.runInThisContext(transpiler.transformSync(code), { filename: join(workspace, "repl"), importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER })) as { value: Json | undefined } | undefined;
		const value = completion?.value;
		const json = asJson(value);

		reply(json === null ? { ok: false, result: null, error: { kind: "unserializable-result", message: `the last value cannot be JSON: ${Bun.inspect(value)}` } } : { ok: true, result: json.json, error: null });
	} catch (error) {
		reply({ ok: false, result: null, error: { kind: "exception", message: withoutOurFrames(error instanceof Error ? (error.stack ?? String(error)) : Bun.inspect(error)) } });
	}
};

createInterface({ input: process.stdin })
	.on("line", (line) => {
		// SAFETY: only the runtime writes to this process's stdin, one `ReplRequest` per line.
		const request = JSON.parse(line) as ReplRequest;

		if ("release" in request) void releaseFor(mcsdk, String(request.release)).then(() => send({ repl: "released", release: request.release }));
		else void evaluationScope.run({ eval: request.eval, parent: request.parent }, () => evaluate(request.eval, request.code, request.takeControl));
	})
	.on("close", () => process.exit(0));

send({ repl: "ready" });
