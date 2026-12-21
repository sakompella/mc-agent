import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

/** How long an act may run before its runtime is killed, unless the call gives its own `timeout`. */
export const ACT_TIMEOUT_MS = 10_000;

/** The warm runtime's program, in the container's copy of the SDK (`mcsdk/commands/act.ts`). */
export const ACT_PROGRAM = "/node_modules/mcsdk/commands/act.ts";

const Ready = Type.Object({ ready: Type.Literal(true) });

const Reply = Type.Object({ act: Type.Integer(), ok: Type.Boolean(), result: Type.String(), output: Type.String(), state: Type.Union([Type.String(), Type.Null()]), ms: Type.Number() });

export type ActReply = Static<typeof Reply>;

export const ActArgs = Type.Object({
	code: Type.String({ minLength: 1, description: "TypeScript: the body of an async function, or one expression, whose value the call answers" }),
	timeout: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 60, description: `Seconds before the act is ended (default ${ACT_TIMEOUT_MS / 1000})` })),
});

export const ACT_DESCRIPTION = [
	"Runs a short TypeScript snippet in a warm runtime: one Bun process in the sandbox, kept between calls, that holds an SDK connection and takes control before each snippet, so a call costs tens of milliseconds, not a new program.",
	"The snippet is the body of an async function, or one expression; `await` works. In scope: `mcsdk`, `core` and `bot` (mcsdk's), `waitFor`, `state` (the `FairState` before the snippet ran, read only when the snippet uses the variable `state`) and `kept`, one object kept across calls for your own values. Import with `await import(...)`.",
	"The call answers the snippet's value (`return` it, or write one expression), its console output and the state after it, or what it threw.",
	"Calls run one at a time. One that passes its `timeout` kills the runtime, which releases the keys and loses `kept`; the next call starts a new one. A program run with bash that takes control preempts the runtime until its next act.",
	"Use act for a few quick steps at a time, such as look, observe, aim and mine; write a program and run it with bash for longer work.",
].join(" ");

/** What an act answers: the runtime's reply, or why there was none (the runtime timed out, ended or could not start), and whether a new runtime was started for it. */
export type ActAnswer = { kind: "replied"; reply: ActReply; started: boolean } | { kind: "failed"; message: string; started: boolean };

export type Acts = {
	/**
	 * Runs `code` in the warm runtime of `env`, starting one first if none runs there; `span` is the act's trace span, the parent of a runtime it starts. The reply
	 * carries the state after the snippet only with `stateAfter`, as reading it waits for a fresh frame.
	 */
	run(code: string, options: { env: ExecutionEnv; span: string; timeoutMs: number; signal: AbortSignal | undefined; stateAfter: boolean }): Promise<ActAnswer>;
};

type Runtime = {
	env: ExecutionEnv;
	dir: string;
	next: number;
	ready: Promise<{ kind: "ready" } | Halt>;
	replies: Map<number, (reply: ActReply) => void>;
	ended: Promise<Halt>;
	kill: () => void;
};

const STDERR_TAIL = 2000;

/** Why an act got no reply. */
type Halt = { kind: "timed-out" } | { kind: "aborted" } | { kind: "ended"; message: string };

/** A line of the runtime's stdout; null for one that is neither, which only a crash of Bun itself writes. */
const lineOf = (line: string): Static<typeof Ready> | ActReply | null => {
	try {
		const parsed = JSON.parse(line);

		return Value.Check(Ready, parsed) || Value.Check(Reply, parsed) ? parsed : null;
	} catch {
		return null;
	}
};

/**
 * The main loop's acts: each snippet runs in one long-lived Bun process in the sandbox (`ACT_PROGRAM`), started at the first act and again after one ended,
 * so an act costs no process start, no broker connect and no take of control. Acts run one at a time. An act past its timeout, or aborted, kills the runtime,
 * which ends its execution and so releases its keys; the next act starts a new one.
 */
export const openActs = (program: string = ACT_PROGRAM): Acts => {
	let current: Runtime | null = null;
	let queue = Promise.resolve();

	const start = async (env: ExecutionEnv, span: string): Promise<Runtime> => {
		const made = await env.createTempDir("lamo-act-", BACKGROUND_CONTEXT);

		if (!made.ok) throw new Error(`cannot make the act runtime's directory: ${made.error.message}`);
		const dir = made.value;
		const controller = new AbortController();
		const replies = new Map<number, (reply: ActReply) => void>();
		const ready = Promise.withResolvers<{ kind: "ready" } | Halt>();
		let stdout = "";
		let stderr = "";

		const onOutput = (text: string, _context: Context, info: { stream: "stdout" | "stderr" }): void => {
			if (info.stream === "stderr") {
				stderr = (stderr + text).slice(-STDERR_TAIL);

				return;
			}

			stdout += text;
			const lines = stdout.split("\n");

			stdout = lines.pop() ?? "";

			for (const line of lines) {
				const parsed = lineOf(line);

				if (parsed === null) continue;

				if ("ready" in parsed) ready.resolve({ kind: "ready" });
				else replies.get(parsed.act)?.(parsed);
			}
		};

		const ended = env.exec(["bun", program, dir], { env: { MCSDK_PARENT: span }, inheritEnv: true, onOutput }, withAbortSignal(controller.signal, BACKGROUND_CONTEXT)).then((result) => {
			const why = result.ok ? `exit code ${result.value.exitCode}` : result.error.message;
			const halt = { kind: "ended", message: `the act runtime ended (${why})${stderr === "" ? "" : `: ${stderr.trim()}`}` } as const;

			ready.resolve(halt);

			if (current?.dir === dir) current = null;

			return halt;
		});

		return { env, dir, next: 0, ready: ready.promise, replies, ended, kill: () => controller.abort() };
	};

	const act = async (code: string, options: Parameters<Acts["run"]>[1]): Promise<ActAnswer> => {
		const fresh = current === null || current.env !== options.env;

		if (fresh) current?.kill();
		const runtime = fresh || current === null ? await start(options.env, options.span) : current;

		current = runtime;

		const failed = (message: string): ActAnswer => {
			runtime.kill();

			if (current === runtime) current = null;

			return { kind: "failed", message, started: fresh };
		};

		const id = ++runtime.next;
		const replied = new Promise<{ kind: "replied"; reply: ActReply }>((resolve) => runtime.replies.set(id, (reply) => resolve({ kind: "replied", reply })));
		const timer = Promise.withResolvers<Halt>();
		const timeout = setTimeout(() => timer.resolve({ kind: "timed-out" }), options.timeoutMs);
		const aborted = new Promise<Halt>((resolve) => options.signal?.addEventListener("abort", () => resolve({ kind: "aborted" }), { once: true }));

		const why = (halt: Halt, waiting: string): string =>
			halt.kind === "timed-out" ? `${waiting} for ${options.timeoutMs / 1000} s; the runtime was killed, with what \`kept\` held` : halt.kind === "aborted" ? "aborted" : halt.message;

		try {
			const started = await Promise.race([runtime.ready, timer.promise, aborted]);

			if (started.kind !== "ready") return failed(why(started, "the act runtime did not start"));
			const request = `${runtime.dir}/${id}`;
			const written = await options.env.writeFile(`${request}.tmp`, JSON.stringify({ code, stateAfter: options.stateAfter }), BACKGROUND_CONTEXT);
			const renamed = written.ok ? await options.env.renameFile(`${request}.tmp`, `${request}.json`, BACKGROUND_CONTEXT) : written;

			if (!renamed.ok) return failed(`cannot hand the act to the runtime: ${renamed.error.message}`);
			const end = await Promise.race([replied, timer.promise, aborted, runtime.ended]);

			return end.kind === "replied" ? { kind: "replied", reply: end.reply, started: fresh } : failed(why(end, "the act ran"));
		} finally {
			clearTimeout(timeout);
			runtime.replies.delete(id);
		}
	};

	return {
		run: (code, options) => {
			const answered = queue.then(() => act(code, options));

			queue = answered.then(
				() => undefined,
				() => undefined,
			);

			return answered;
		},
	};
};
