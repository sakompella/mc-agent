import { Result, TaggedError } from "better-result";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { EvalResult, ReplReply, ReplRequest } from "../../mcsdk/src/execution.ts";
import { type Container, SDK_MOUNT, WORKSPACE_MOUNT } from "./launcher.ts";
import type { Host } from "./runtime.ts";

/** One evaluation of TypeScript in the REPL: the code, how long it may run, whether the REPL takes control for it (preempting a job that holds it), whether it supersedes an evaluation still running, and the span of the tool call that asked for it. */
export type EvalRequest = { code: string; timeoutMs: number; takeControl: boolean; supersede: boolean; startedBy: string | null };

/** The evaluation did not start: another is running and this one did not ask to supersede it, or the REPL could not start. */
export class EvalRefused extends TaggedError("EvalRefused")<{ message: string }> {}

export type Repl = {
	eval(request: EvalRequest): Promise<Result<EvalResult, EvalRefused>>;
	/** Cancels the running evaluation, if any. */
	cancel(): Promise<void>;
	/** Revokes the newest evaluation's control, answering it as cancelled if it runs, then kills the worker and ends every evaluation's execution still open. */
	stop(): Promise<void>;
};

/** How long the worker may take to answer a ping after an evaluation was abandoned before it is restarted. */
const PING_MS = 1000;

/** The most lines of stray output (written past `console`) one evaluation keeps. */
const MAX_STRAY_LINES = 1000;

/** How many finished evaluations, the newest, keep their executions open, so code they left running may still observe, read events, log and call models. */
export const KEPT_EVALUATIONS = 32;

/** The worker and the executions of its evaluations still open, oldest first. */
type Worker = { container: Container<"pipe">; send: (request: ReplRequest) => void; results: Map<number, (reply: Extract<ReplReply, { repl: "result" }>) => void>; pongs: Map<number, () => void>; stray: string[]; executions: Set<string> };

/** One evaluation, run as an execution of its own. It keeps control, if it took it, until the next evaluation starts, it is abandoned or the REPL stops, so input it left in flight goes on until then. */
type Evaluation = { n: number; execution: string; startedAt: number; settle: (result: EvalResult) => void; done: boolean; timer: Timer | null };

const ReplReplyLine = Type.Union([
	Type.Object({ repl: Type.Literal("ready") }),
	Type.Object({ repl: Type.Literal("pong"), ping: Type.Number() }),
	Type.Object({ repl: Type.Literal("result"), eval: Type.Number(), result: Type.Object({}, { additionalProperties: true }) }),
]);

/** Calls `onLine` with each line of `stream` until it closes. */
const eachLine = async (stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> => {
	const decoder = new TextDecoder();
	let pending = "";

	for await (const chunk of stream) {
		const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");

		pending = lines.pop() ?? "";
		lines.forEach(onLine);
	}

	if (pending !== "") onLine(pending);
};

/**
 * The run's REPL: one worker (`repl-worker.ts`) in a container of its own, started at the first evaluation and kept, so its state lives across evaluations.
 * Each evaluation is an execution of its own, so control is granted to that evaluation and to nothing else. One evaluation runs at a time.
 * An evaluation that times out, is cancelled or is superseded is answered at once, after its control was revoked. Only a newer evaluation's execution can get control, so none of its input applies after, whatever of its code goes on running.
 * An earlier evaluation's execution stays open without control, so its code still running may observe, read events, log and call models, and its game actions are `NoControl`.
 * The executions of the newest `KEPT_EVALUATIONS` finished evaluations stay open, and so does any with a request being answered; once one more finishes, the older idle ones end, and their code's calls are `ClientGone`, as after the REPL stops.
 * A worker that does not answer after a timeout or a cancel is killed, the executions of its evaluations end, and the next evaluation starts a new one, with no state.
 */
export const startRepl = (host: Host): Repl => {
	let worker: Promise<Result<Worker, EvalRefused>> | null = null;
	let active: Worker | null = null;
	let newest: Evaluation | null = null;
	let evaluations = 0;
	let pings = 0;

	const endOldIdle = async (live: Worker): Promise<void> => {
		const running = newest !== null && !newest.done ? newest.execution : null;
		const finished = [...live.executions].filter((execution) => execution !== running);

		for (const execution of finished.slice(0, -KEPT_EVALUATIONS)) if (await host.endIdle(execution)) live.executions.delete(execution);
	};

	const answer = (evaluation: Evaluation, result: Omit<EvalResult, "elapsedMs">): void => {
		if (evaluation.done) return;
		evaluation.done = true;

		if (evaluation.timer !== null) clearTimeout(evaluation.timer);
		evaluation.settle({ ...result, elapsedMs: Math.round(performance.now() - evaluation.startedAt) });

		if (active !== null) void endOldIdle(active);
	};

	const failed = (kind: NonNullable<EvalResult["error"]>["kind"], message: string): Omit<EvalResult, "elapsedMs"> => ({ ok: false, result: null, logs: [], error: { kind, message }, activeActions: [] });

	/** Kills the worker, then ends its evaluations' executions without waiting for their model calls to settle. */
	const stopWorker = async (live: Worker): Promise<void> => {
		if (active !== live) return;
		active = null;
		worker = null;
		await live.container.kill();

		for (const execution of live.executions) void host.end(execution);
	};

	const startWorker = async (): Promise<Result<Worker, EvalRefused>> => {
		const container = await host.start(null, ["bun", "run", `${SDK_MOUNT}/src/repl-worker.ts`, WORKSPACE_MOUNT], true);

		if (container.isErr()) return Result.err(new EvalRefused({ message: `the REPL could not start: ${container.error.message}` }));

		const { proc } = container.value;
		const { promise: ready, resolve: onReady } = Promise.withResolvers<boolean>();

		const live: Worker = {
			container: container.value,
			send: (request) => void proc.stdin?.write(`${JSON.stringify(request)}\n`),
			results: new Map(),
			pongs: new Map(),
			stray: [],
			executions: new Set(),
		};

		const onLine = (line: string): void => {
			const parsed = Result.try(() => JSON.parse(line));
			const reply = parsed.isOk() && Value.Check(ReplReplyLine, parsed.value) ? parsed.value : null;

			if (reply === null) {
				if (live.stray.length < MAX_STRAY_LINES) live.stray.push(line);

				return;
			}

			// SAFETY: the line fits one of the worker's replies.
			const typed = reply as ReplReply;

			if (typed.repl === "ready") onReady(true);
			else if (typed.repl === "pong") live.pongs.get(typed.ping)?.();
			else live.results.get(typed.eval)?.(typed);
		};

		void eachLine(proc.stdout, onLine);
		void eachLine(proc.stderr, (line) => live.stray.length < MAX_STRAY_LINES && live.stray.push(line));
		void proc.exited.then(async (code) => {
			onReady(false);

			if (active !== live) return;
			await stopWorker(live);

			if (newest === null) return;
			await host.revoke(newest.execution);
			answer(newest, failed("exception", `the REPL process ended (exit ${code}); its state is gone`));
		});

		if (!(await ready)) return Result.err(new EvalRefused({ message: "the REPL exited before it was ready" }));
		active = live;

		return Result.ok(live);
	};

	/** Whether the worker still answers, so it is not stuck in a loop. */
	const answers = (live: Worker): Promise<boolean> => {
		const ping = ++pings;
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const timer = setTimeout(() => resolve(false), PING_MS);

		live.pongs.set(ping, () => {
			clearTimeout(timer);
			resolve(true);
		});
		live.send({ ping });

		return promise.finally(() => live.pongs.delete(ping));
	};

	const abandon = async (evaluation: Evaluation, kind: "timeout" | "cancelled" | "superseded", message: string): Promise<void> => {
		const live = active;

		live?.results.delete(evaluation.n);
		await host.revoke(evaluation.execution);
		const stuck = kind !== "superseded" && live !== null && !(await answers(live));

		if (stuck) await stopWorker(live);
		answer(evaluation, failed(kind, stuck ? `${message}; the REPL did not answer, so it was killed, and its state is gone` : `${message}; its code may still be running in the REPL, but without control, so its game actions are refused`));
	};

	return {
		eval: async (request) => {
			const registered = await host.register(request.startedBy);

			if (registered.isErr()) return Result.err(new EvalRefused({ message: registered.error.message }));
			const { execution, token } = registered.value;
			const previous = newest;

			if (previous !== null && !previous.done && !request.supersede) {
				await host.end(execution);

				return Result.err(new EvalRefused({ message: "an evaluation is running; ask to supersede it" }));
			}

			const { promise, resolve } = Promise.withResolvers<EvalResult>();
			const evaluation: Evaluation = { n: ++evaluations, execution, startedAt: performance.now(), settle: resolve, done: false, timer: null };

			newest = evaluation;

			if (previous !== null) await (previous.done ? host.revoke(previous.execution) : abandon(previous, "superseded", "a newer evaluation superseded this one"));
			worker ??= startWorker();
			const live = await worker;

			if (live.isErr()) {
				worker = null;
				await host.end(execution);
				answer(evaluation, failed("exception", live.error.message));

				return Result.err(live.error);
			}

			live.value.executions.add(execution);

			if (!evaluation.done && request.takeControl) {
				const taken = await host.takeControl(execution);

				if (taken.isErr()) answer(evaluation, failed("exception", `the REPL could not take control: ${taken.error.message}`));
			}

			if (!evaluation.done) {
				live.value.stray.length = 0;
				live.value.results.set(evaluation.n, (reply) => {
					live.value.results.delete(evaluation.n);
					const stray = live.value.stray.splice(0);

					answer(evaluation, { ...reply.result, logs: [...reply.result.logs, ...stray] });
				});
				evaluation.timer = setTimeout(() => void abandon(evaluation, "timeout", `the evaluation ran past ${request.timeoutMs} ms`), request.timeoutMs);
				live.value.send({ eval: evaluation.n, token, code: request.code });
			}

			return Result.ok(await promise);
		},
		cancel: async () => {
			if (newest !== null && !newest.done) await abandon(newest, "cancelled", "the evaluation was cancelled");
		},
		stop: async () => {
			const last = newest;

			newest = null;

			if (last !== null) {
				active?.results.delete(last.n);
				await host.revoke(last.execution);
				answer(last, failed("cancelled", "the REPL stopped"));
			}

			const live = worker === null ? null : (await worker).unwrapOr(null);

			if (live !== null) await stopWorker(live);
		},
	};
};
