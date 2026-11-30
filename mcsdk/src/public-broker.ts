import type { Result } from "better-result";
import type {
	AimArgs,
	Applied,
	ClickArgs,
	CommandId,
	ControlStatus,
	InteractInput,
	LogFields,
	LogLevel,
	LookArgs,
	MoveArgs,
	Observation,
	ObserveArgs,
	PlumbingError,
	Settled,
	StateDump,
} from "./public.ts";
import type { AiJson, Decision, DecisionArgs, ForkArgs, GenerateArgs, ImageProblem } from "./public-ai.ts";
import type { EventsArgs, EventsBatch } from "./public-events.ts";

export type ErrorCode =
	| "bad-json"
	| "bad-request"
	| "unknown-kind"
	| "too-large"
	| "not-bound"
	| "execution-ended"
	| "no-control"
	| "preempted"
	| "read-off"
	| "client-gone"
	| "trace-failed"
	| "unknown-alias"
	| "unknown-frame"
	| "spend-cap"
	| "busy"
	| "quota"
	| "model-error"
	| "bad-image"
	| "frames-off";

/** A request the broker refused, as it says so. `field` is a JSON pointer into the request at what was refused, for `bad-request` and `read-off`; `reason` says what is wrong with the image of a `bad-image`; `by` and `at` say who took control and when, for `preempted`. */
export type Refusal = { code: ErrorCode; message: string; field?: string; reason?: ImageProblem; by?: string; at?: string };

/** A game action's outcome as the broker sends it, as JSON. */
export type WireOutcome<T> = { ok: true; value: T } | { ok: false; error: PlumbingError };

/** An observation as the broker sends it: the pixels' bytes are base64. */
export type WireObservation = Observation & { pixels?: { width: number; height: number; rgba: string } };

/** A papercut report: what got in the way in the SDK or the harness (at most 500 characters), what was expected and what happened (at most 4000 each), and how to see it again (at most 8000). */
export type Papercut = { summary: string; expected: string; happened: string; reproduce?: string };

/** A heartbeat to set: one wake-up of the main conversation after `ms` of play (5 000 to 86 400 000), or with `every` one each `ms` until it is cancelled or the run ends, with `note` (1 to 1000 characters, not blank) in its message. */
export type HeartbeatArgs = { ms: number; every?: boolean; note?: string };

/** A pending heartbeat: its id, whether it repeats, its delay or period, the play time left until it fires next, and its note. */
export type PendingHeartbeat = { id: string; every: boolean; ms: number; leftMs: number; note: string | null };

/** What an execution says of itself in `hello`: the span it hangs under, and the path and source of the program it runs. */
export type Hello = { parent?: string; program?: { path: string; source?: string } };

/**
 * Every request kind the broker takes from the sandbox, with its arguments and the result it answers. The SDK's calls are built on these;
 * `core.send` sends any of them as it is. The connection says `hello` before its first request, so another `hello` is refused.
 */
export type BrokerRequests = {
	ping: { args: {}; result: { pong: true } };
	hello: { args: Hello; result: { run: string; execution: string } };
	observe: { args: ObserveArgs; result: WireObservation };
	state: { args: {}; result: StateDump };
	"events.read": { args: EventsArgs; result: EventsBatch };
	move: { args: MoveArgs; result: WireOutcome<Applied> };
	look: { args: LookArgs; result: WireOutcome<Applied> };
	aim: { args: AimArgs; result: WireOutcome<Applied> };
	interact: { args: { input: InteractInput }; result: WireOutcome<Applied> };
	settled: { args: { command: CommandId }; result: WireOutcome<Settled> };
	"gui.click": { args: ClickArgs; result: WireOutcome<Applied> };
	say: { args: { text: string }; result: WireOutcome<Applied> };
	stop: { args: {}; result: WireOutcome<Applied> };
	"control.status": { args: {}; result: ControlStatus };
	"control.take": { args: {}; result: ControlStatus };
	"control.release": { args: {}; result: ControlStatus };
	log: { args: { level?: LogLevel; event: string; fields?: LogFields }; result: { span: string } };
	papercut: { args: Papercut; result: { recorded: true } };
	notify: { args: { text: string }; result: { seq: number } };
	heartbeat: { args: HeartbeatArgs; result: { id: string } };
	"heartbeat.list": { args: {}; result: { heartbeats: PendingHeartbeat[] } };
	"heartbeat.cancel": { args: { heartbeat: string }; result: { cancelled: string } };
	"ai.generate": { args: GenerateArgs; result: AiJson };
	"ai.decide": { args: DecisionArgs; result: Decision };
	"ai.fork": { args: ForkArgs; result: AiJson };
};

/** One broker request: its `kind` and its arguments. */
export type BrokerRequest = { [K in keyof BrokerRequests]: { kind: K } & BrokerRequests[K]["args"] }[keyof BrokerRequests];

/** The broker's answer to `request`: its result, or its refusal. */
export type BrokerAnswer<R extends BrokerRequest> = Result<BrokerRequests[R["kind"]]["result"], Refusal>;
