import { type Answered, refused } from "./broker-answer.ts";
import type { Execution } from "./broker-executions.ts";
import type { Ownership } from "./control.ts";
import type { Forks } from "./fork.ts";
import type { RuntimeRequest, RuntimeResults } from "./protocol.ts";
import type { Json } from "./trace.ts";

/** What the runtime socket's handlers work with: control, the forks and the run's log quota. */
export type RuntimeBroker = { readonly control: Ownership<Execution>; readonly forks: Forks; readonly reserveLog: (text: string) => boolean };

type RuntimeKind = RuntimeRequest["kind"];

type RequestOf = { [K in RuntimeKind]: Extract<RuntimeRequest, { kind: K }> };

type Answer = Promise<Answered<RuntimeResults>>;

/** A handler for each of the runtime socket's kinds, so that a kind without one does not compile. */
type RuntimeHandlers = { [K in RuntimeKind]: (request: RequestOf[K], broker: RuntimeBroker) => Answer };

const answerRuntimeKind: RuntimeHandlers = {
	"fork.answer": async (request, { forks }) => ({
		response: { id: request.id, ok: true, result: { answered: forks.answer(request) } },
		kind: "event",
		name: request.kind,
		status: "ok",
		attrs: { fork: request.fork },
	}),

	"control.pause": async (request, { control }) => {
		const held = (await control.pause())?.id ?? null;

		return { response: { id: request.id, ok: true, result: { held } }, kind: "event", name: request.kind, status: "ok", attrs: { held } };
	},

	"control.resume": async (request, { control }) => {
		const held = control.resume()?.id ?? null;

		return { response: { id: request.id, ok: true, result: { held } }, kind: "event", name: request.kind, status: "ok", attrs: { held } };
	},

	"control.close": async (request, { control }) => {
		await control.close();

		return { response: { id: request.id, ok: true, result: { closed: true } }, kind: "event", name: request.kind, status: "ok", attrs: {} };
	},

	"trace.write": async (request, { reserveLog }) => {
		const { id, line } = request;

		if (!reserveLog(JSON.stringify(line))) return refused(id, { code: "quota", message: "the run log record or text limit was reached" }, request.kind);

		// SAFETY: the line was parsed from JSON, so its attributes are JSON.
		return {
			response: { id, ok: true, result: { span: line.span } },
			kind: line.kind,
			name: line.name,
			status: line.status,
			attrs: {},
			line: { ...line, attrs: line.attrs as Record<string, Json> },
		};
	},
};

const dispatch = <K extends RuntimeKind>(kind: K, request: RequestOf[K], broker: RuntimeBroker): Answer => answerRuntimeKind[kind](request, broker);

/** The answer to one request of the runtime socket. */
export const answerRuntime = (request: RuntimeRequest, broker: RuntimeBroker): Answer => dispatch(request.kind, request, broker);
