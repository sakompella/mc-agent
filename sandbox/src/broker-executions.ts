import type { Socket } from "node:net";
import { type Static, Type } from "typebox";
import { refusalOf } from "./broker-answer.ts";
import type { Ownership } from "./control.ts";
import type { Forks } from "./fork.ts";
import type { Received, SandboxRequest } from "./protocol.ts";
import { spanId, type TraceLine } from "./trace.ts";

export const InFlightCall = Type.Object({ execution: Type.String(), request: Type.String(), kind: Type.String(), span: Type.String(), start: Type.String() });

export type InFlightCall = Static<typeof InFlightCall>;

/**
 * One connection from the sandbox that said `hello`: a process the agent started. `span` is the execution's span; every request of the execution hangs under it.
 * `ending` aborts when the execution ends, which cancels its model calls.
 * `claimedParent` and `program` are what the process said of itself in `hello`, claims from inside the sandbox that only label the trace; `source` names the program's source as a blob.
 */
export type Execution = {
	id: string;
	span: string;
	claimedParent: string | null;
	program: string | null;
	source: string | null;
	startedAt: string;
	ended: boolean;
	capability: "main" | "fork";
	fork: string | null;
	socket: Socket;
	said: number;
	ending: AbortController;
	usage: { requests: number; refusals: number; requestBytes: number; responseBytes: number };
	refusals: { since: number; count: number };
	inFlight: Map<string, InFlightCall>;
	calls: Set<Promise<void>>;
};

/** How the broker came to end an execution: its connection closed (the program exited or was killed, which the broker cannot tell apart; the bash record of its command says), the broker closed it for a flood of refusals, or the run stopped with it connected. */
export type ExecutionEnd = "hung-up" | "refusal-limit" | "run-end";

export type Connection = { socket: Socket; capability: "main" | "fork"; execution: Execution | null };

/** What the executions need of the broker: its clock, forks, control and trace, the program sources' store and what an execution's model calls cost. */
type ExecutionsOptions = {
	now: () => Date;
	forks: Forks;
	control: Ownership<Execution>;
	write: (line: Omit<TraceLine, "run">) => boolean;
	blob?: (text: string) => string;
	spentOn: (execution: string) => number | null;
	onExecutions?: (live: number) => void;
};

/**
 * The broker's executions: one for each connection that said `hello`, until it ends; the bash command each program's span claims, so that a refusal can name it and the command's end can name its newest call in flight;
 * and the fork each fork socket's parent span belongs to.
 */
export const openExecutions = (options: ExecutionsOptions) => {
	const { now, forks, control, write } = options;
	const live = new Map<string, Execution>();
	const warm = new Set<string>();
	const reportPrograms = (): void => options.onExecutions?.(live.size - warm.size);
	const forkParents = new Map<string, string>();
	const bashCalls = new Map<string, InFlightCall | null>();
	/** The id of the bash command each span belongs to, so a refusal can name the command that started a program. Kept for the whole run: one small entry per command. */
	const bashIds = new Map<string, number>();
	/** The executions that have ended but whose span is not written yet; the broker stops only once they are. */
	const endings = new Set<Promise<void>>();

	/** Starts the execution of a connection that said `hello`. */
	const start = (hello: Received<Extract<SandboxRequest, { kind: "hello" }>>, connection: Connection): Execution => {
		const source = hello.program?.source ?? null;

		const started: Execution = {
			id: `x-${spanId().slice(0, 8)}`,
			span: spanId(),
			claimedParent: hello.parent ?? null,
			program: hello.program?.path ?? null,
			source: source === null ? null : (options.blob?.(source) ?? null),
			startedAt: now().toISOString(),
			ended: false,
			capability: connection.capability,
			fork: connection.capability === "fork" ? (forkParents.get(hello.parent ?? "") ?? null) : null,
			socket: connection.socket,
			said: 0,
			ending: new AbortController(),
			usage: { requests: 0, refusals: 0, requestBytes: 0, responseBytes: 0 },
			refusals: { since: now().getTime(), count: 0 },
			inFlight: new Map(),
			calls: new Set(),
		};

		live.set(started.id, started);
		reportPrograms();
		connection.execution = started;

		return started;
	};

	const endExecution = async (execution: Execution, endedBy: ExecutionEnd): Promise<void> => {
		const pending = [...execution.inFlight.values()].at(-1) ?? null;
		const parent = execution.claimedParent;

		if (parent !== null && bashCalls.has(parent) && pending !== null) {
			const previous = bashCalls.get(parent);

			if (previous == null || pending.start >= previous.start) bashCalls.set(parent, pending);
		}

		execution.ending.abort();
		forks.cancel(execution.id);
		live.delete(execution.id);
		warm.delete(execution.id);
		reportPrograms();
		await control.revoke(execution);
		execution.socket.end(`${JSON.stringify(refusalOf(null, { code: "execution-ended", message: "this execution has ended" }))}\n`);
		await Promise.all(execution.calls);
		write({
			execution: execution.id,
			span: execution.span,
			parent: execution.claimedParent,
			kind: "execution",
			name: "execution",
			start: execution.startedAt,
			end: now().toISOString(),
			status: "ok",
			attrs: {
				socket: execution.capability,
				fork: execution.fork,
				program: execution.program,
				source: execution.source,
				endedBy,
				spendUsd: options.spentOn(execution.id),
				...execution.usage,
			},
		});
	};

	/** Ends an execution: its control, if it held it, is freed at once and its connection is closed; its model calls and forks are cancelled; its span is written once all in-flight calls settle, with `endedBy`, request and byte counters and what its model calls cost (`Ai.spentOn`). */
	const end = (execution: Execution, endedBy: ExecutionEnd): Promise<void> => {
		if (execution.ended) return Promise.resolve();
		execution.ended = true;
		const ending = endExecution(execution, endedBy);

		endings.add(ending);
		void ending.finally(() => endings.delete(ending));

		return ending;
	};

	return {
		start,
		end,
		/** Only the tool's own long-lived connection stays idle between acts. Other programs still hold off a nudge. */
		warmAct: (span: string, program: string): void => {
			const runtime = [...live.values()].find((one) => one.capability === "main" && one.claimedParent === span && one.program === program);

			if (runtime === undefined || warm.has(runtime.id)) return;
			warm.add(runtime.id);
			reportPrograms();
		},
		/** The executions connected now. */
		live: (): Execution[] => [...live.values()],
		/** Resolves once every ended execution's span is written. */
		ended: async (): Promise<void> => void (await Promise.all(endings)),
		/** The id of the bash command `span` belongs to, if it is one. */
		bashIdOf: (span: string | null): number | null => (span === null ? null : (bashIds.get(span) ?? null)),
		bashCalls: {
			start: (span: string, id: number): void => {
				bashCalls.set(span, null);
				bashIds.set(span, id);
			},
			end: (span: string): InFlightCall | null => {
				let last = bashCalls.get(span) ?? null;

				for (const execution of live.values()) {
					if (execution.claimedParent !== span) continue;

					for (const pending of execution.inFlight.values()) if (last === null || pending.start >= last.start) last = pending;
				}

				bashCalls.delete(span);

				return last;
			},
		},
		recordForkParent: (parent: string, fork: string): void => {
			forkParents.set(parent, fork);
		},
	};
};

export type Executions = ReturnType<typeof openExecutions>;
