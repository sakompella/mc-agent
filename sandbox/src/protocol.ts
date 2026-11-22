import type { Refusal } from "../../mcsdk/src/refusal.ts";
import { Result, TaggedError } from "better-result";
import { type Static, type TObject, Type } from "typebox";
import { Value } from "typebox/value";
import type * as sdk from "../../mcsdk/src/public.ts";
import { GuiClickArgs, InteractArgs } from "./interact.ts";
import { explainFit } from "./schema-fit.ts";
import type { Json } from "./trace.ts";
import { AI_SCHEMAS, type AiResults } from "./ai-protocol.ts";
import { ForkSchema, ForkAnswerSchema } from "./fork.ts";
import { EventsReadSchema } from "./events.ts";
import type { EventsBatch } from "../../mcsdk/src/public.ts";
import type { Papercut as SdkPapercut, WireObservation, WireOutcome } from "../../mcsdk/src/client.ts";
import { HEARTBEAT_LIMITS } from "../../mcsdk/src/heartbeat.ts";

/** The version `hello` reports: the SDK's own. An SDK built for another one fails loudly. */
export { PROTOCOL as PROTOCOL_VERSION } from "../../mcsdk/src/protocol.ts";

const RequestId = Type.String({ minLength: 1, maxLength: 64 });

const Scalar = Type.Union([Type.String({ maxLength: 4096 }), Type.Number(), Type.Boolean(), Type.Null()]);

const closed = <K extends string, P extends Parameters<typeof Type.Object>[0]>(kind: K, properties: P) =>
	Type.Object({ id: RequestId, kind: Type.Literal(kind), ...properties }, { additionalProperties: false });

const Axis = Type.Union([Type.Literal(-1), Type.Literal(0), Type.Literal(1)]);

const HelperRead = Type.Union([
	Type.Literal("heightGrid"),
	Type.Literal("crosshair"),
	Type.Literal("entities"),
	Type.Literal("visibleSurfaces"),
	Type.Literal("itemNames"),
	Type.Literal("screenCues"),
	Type.Literal("subtitles"),
	Type.Literal("coordinates"),
	Type.Literal("around"),
]);

/** The longest move a program may ask for, in milliseconds. */
export const MAX_MOVE_MS = 30_000;

export const LOG_LIMITS = { logRecords: 10_000, logBytes: 50_000_000 } as const;

/** A note has 1 to `chars` characters, and the notes put into the main conversation in any `windowMs` hold at most `windowChars` characters. */
export const NOTE_LIMITS = { chars: 1000, windowMs: 60_000, windowChars: 4000 } as const;

const MoveArgs = {
	forward: Axis,
	strafe: Axis,
	gait: Type.Optional(Type.Union([Type.Literal("walk"), Type.Literal("sprint"), Type.Literal("sneak")])),
	jump: Type.Optional(Type.Boolean()),
	durationMs: Type.Integer({ minimum: 1, maximum: MAX_MOVE_MS }),
};

const LookArgs = { yaw: Type.Number({ minimum: -180, maximum: 180 }), pitch: Type.Number({ minimum: -90, maximum: 90 }) };

const AimArgs = { yaw: Type.Number(), pitch: LookArgs.pitch };

const ObserveArgs = { reads: Type.Optional(Type.Array(HelperRead, { maxItems: 7 })), pixels: Type.Optional(Type.Boolean()) };

/** The most of a program's source `hello` carries, in characters. A longer source is left out. */
export const MAX_SOURCE_CHARS = 48_000;

const SpanRef = Type.Union([Type.String({ minLength: 1, maxLength: 64 }), Type.Null()]);

/** What an execution says of itself: the span of the bash command that started it, and the path and source of the program it runs. Claims from inside the sandbox, which only label the agent's own trace. */
const HelloArgs = {
	protocol: Type.Integer(),
	parent: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
	program: Type.Optional(Type.Object({ path: Type.String({ minLength: 1, maxLength: 4096 }), source: Type.Optional(Type.String({ maxLength: MAX_SOURCE_CHARS })) }, { additionalProperties: false })),
};

/** Chat as a player can type it: not blank, no control character, DEL or section sign (the server disconnects a client that sends one). */
const ChatText = Type.String({ maxLength: 256, pattern: "^[^\\u0000-\\u001f\\u007f\\u00a7]*[^\\s\\u0000-\\u001f\\u007f\\u00a7][^\\u0000-\\u001f\\u007f\\u00a7]*$" });

/** A papercut report (#75): friction the agent met in the SDK or the harness, what it expected and what happened, and how to see it again. */
const PapercutArgs = {
	summary: Type.String({ minLength: 1, maxLength: 500 }),
	expected: Type.String({ minLength: 1, maxLength: 4000 }),
	happened: Type.String({ minLength: 1, maxLength: 4000 }),
	reproduce: Type.Optional(Type.String({ maxLength: 8000 })),
};

/** A note: 1 to `NOTE_LIMITS.chars` characters, not blank. */
const NoteText = Type.String({ minLength: 1, maxLength: NOTE_LIMITS.chars, pattern: "\\S" });

const HeartbeatArgs = { ms: Type.Integer({ minimum: HEARTBEAT_LIMITS.minMs, maximum: HEARTBEAT_LIMITS.maxMs }), every: Type.Optional(Type.Boolean()), note: Type.Optional(NoteText) };

const SANDBOX_SCHEMAS = [
	...AI_SCHEMAS,
	ForkSchema,
	closed("ping", {}),
	closed("hello", HelloArgs),
	closed("observe", ObserveArgs),
	closed("state", {}),
	EventsReadSchema,
	closed("move", MoveArgs),
	closed("look", LookArgs),
	closed("aim", AimArgs),
	closed("say", { text: ChatText }),
	closed("papercut", PapercutArgs),
	closed("notify", { text: NoteText }),
	closed("heartbeat", HeartbeatArgs),
	closed("heartbeat.list", {}),
	closed("heartbeat.cancel", { heartbeat: Type.String({ minLength: 1, maxLength: 16 }) }),
	closed("stop", {}),
	closed("interact", InteractArgs),
	closed("settled", { command: Type.String({ minLength: 1, maxLength: 256 }) }),
	closed("gui.click", GuiClickArgs),
	closed("control.status", {}),
	closed("control.take", {}),
	closed("control.release", {}),
	closed("log", {
		level: Type.Optional(Type.Union([Type.Literal("info"), Type.Literal("warn"), Type.Literal("error")])),
		event: Type.String({ pattern: "^[a-z][a-z0-9_.-]{0,63}$" }),
		fields: Type.Optional(Type.Record(Type.String({ maxLength: 64 }), Scalar, { maxProperties: 32 })),
	}),
] as const;

/** The span a runtime request hangs under in the trace: the main loop's tool call that asked for it, or none. */
const Parent = { parent: SpanRef };

/** A span or event of the runtime's own, which the broker writes into the trace as the run's one writer. */
const RuntimeTraceLine = Type.Object(
	{
		execution: Type.Union([Type.String({ maxLength: 64 }), Type.Null()]),
		span: Type.String({ minLength: 1, maxLength: 64 }),
		...Parent,
		kind: Type.Union([Type.Literal("turn"), Type.Literal("compaction"), Type.Literal("tool-call"), Type.Literal("papercut"), Type.Literal("event"), Type.Literal("bash"), Type.Literal("phase")]),
		name: Type.String({ minLength: 1, maxLength: 128 }),
		start: Type.String(),
		end: Type.Union([Type.String(), Type.Null()]),
		status: Type.Union([Type.Literal("ok"), Type.Literal("refused"), Type.Literal("error"), Type.Literal("unknown"), Type.Literal("aborted")]),
		attrs: Type.Record(Type.String(), Type.Unknown()),
	},
	{ additionalProperties: false },
);

const RUNTIME_SCHEMAS = [ForkAnswerSchema, closed("control.pause", {}), closed("control.resume", {}), closed("control.close", {}), closed("trace.write", { line: RuntimeTraceLine })] as const;

/**
 * Everything a sandboxed program may ask the broker, on the socket mounted into the container. The set is closed: a kind that is not here is refused, and no kind starts a process or a container.
 * To add a kind: a schema here, its result in `SandboxResults`, and a case in the broker's `answer` (the compiler checks the last two).
 */
export const SandboxRequest = Type.Union([...SANDBOX_SCHEMAS]);

export type SandboxRequest = Static<typeof SandboxRequest>;

export type Papercut = Omit<Extract<SandboxRequest, { kind: "papercut" }>, "id" | "kind">;

/** What the runtime may ask, on the socket that stays in the run's control area and is never mounted. */
export const RuntimeRequest = Type.Union([...RUNTIME_SCHEMAS]);

export type RuntimeRequest = Static<typeof RuntimeRequest>;

/** The game actions: the kinds that only the execution holding control may send. Chat holds no key, so `say` needs no control. */
export type GameAction = Extract<SandboxRequest, { kind: "move" | "look" | "aim" | "stop" | "interact" | "gui.click" }>;

export type ActionOutcome = WireOutcome<sdk.Applied>;

export type SettledOutcome = WireOutcome<sdk.Settled>;

export type SandboxResults = AiResults & {
	"ai.fork": sdk.AiJson;
	ping: { pong: true };
	hello: { run: string; execution: string; protocol: number };
	observe: WireObservation;
	state: sdk.StateDump;
	"events.read": EventsBatch;
	move: ActionOutcome;
	look: ActionOutcome;
	aim: ActionOutcome;
	say: ActionOutcome;
	papercut: { recorded: true };
	/** The note's sequence number in the run's events. */
	notify: { seq: number };
	/** The new heartbeat's id. */
	heartbeat: { id: string };
	"heartbeat.list": { heartbeats: sdk.PendingHeartbeat[] };
	"heartbeat.cancel": { cancelled: string };
	stop: ActionOutcome;
	interact: ActionOutcome;
	settled: SettledOutcome;
	"gui.click": ActionOutcome;
	"control.status": sdk.ControlStatus;
	/** Whether this execution holds control now: it does unless the run is paused. */
	"control.take": sdk.ControlStatus;
	"control.release": sdk.ControlStatus;
	/** The span of the trace line the log became. */
	log: { span: string };
};

export type RuntimeResults = {
	"fork.answer": { answered: boolean };
	/** The holder, which keeps control but may send no input until `control.resume`; its input in flight was refused and its keys released. */
	"control.pause": { held: string | null };
	/** The holder, which may send input again. */
	"control.resume": { held: string | null };
	/** Game input is closed for the rest of the run: the holder lost control, its input in flight was refused and its keys released, and every later game request is refused. */
	"control.close": { closed: true };
	"trace.write": { span: string };
};

const PHASE = { validation: Type.Literal("validation"), ownership: Type.Literal("ownership"), application: Type.Literal("application"), dispatch: Type.Literal("dispatch") };

const errorOf = <K extends string, P extends Parameters<typeof Type.Object>[0]>(kind: K, properties: P) => Type.Object({ kind: Type.Literal(kind), ...properties }, { additionalProperties: false });

/** The closed shapes of a game action's result: the receipt of applied input, or a plumbing error. No field for position, facing or reach: a hold's displacement, the one effect (ADR-0044), is `settled`'s. */
export const AppliedSchema = Type.Object(
	{
		command: Type.String(),
		appliedAt: Type.Number(),
		ended: Type.Optional(Type.Union([Type.Literal("duration"), Type.Literal("replaced"), Type.Literal("stopped")])),
		turn: Type.Optional(Type.Object({ yaw: Type.Number(), pitch: Type.Number() }, { additionalProperties: false })),
	},
	{ additionalProperties: false },
);

export const PlumbingErrorSchema = Type.Union([
	errorOf("BadArgument", { phase: PHASE.validation, field: Type.String(), message: Type.String() }),
	errorOf("ReadOff", { phase: PHASE.validation, read: HelperRead, message: Type.String() }),
	errorOf("NoControl", { phase: PHASE.ownership, message: Type.String() }),
	errorOf("Preempted", { phase: PHASE.ownership, by: Type.String(), at: Type.String(), message: Type.String() }),
	errorOf("StaleCommand", { phase: PHASE.ownership }),
	errorOf("StaleScreen", { phase: PHASE.application }),
	errorOf("ScreenNotClickable", { phase: PHASE.application }),
	errorOf("Busy", { phase: PHASE.dispatch, reason: Type.Optional(Type.Union([Type.Literal("expired"), Type.Literal("unsupported")])) }),
	errorOf("ClientGone", { phase: PHASE.dispatch }),
	errorOf("ApplicationUnknown", { phase: PHASE.application, command: Type.String() }),
	errorOf("Cancelled", { phase: PHASE.ownership, reason: Type.Union([Type.Literal("preempted"), Type.Literal("control-lost")]) }),
]);

export const ActionOutcomeSchema = Type.Union([
	Type.Object({ ok: Type.Literal(true), value: AppliedSchema }, { additionalProperties: false }),
	Type.Object({ ok: Type.Literal(false), error: PlumbingErrorSchema }, { additionalProperties: false }),
]);

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** The SDK's types and the broker's schemas are one contract: these fail to compile when they drift apart. */
const _sameContract: [
	Same<Static<typeof ActionOutcomeSchema>, ActionOutcome>,
	Same<Omit<Extract<SandboxRequest, { kind: "move" }>, "id" | "kind">, sdk.MoveArgs>,
	Same<Omit<Extract<SandboxRequest, { kind: "look" }>, "id" | "kind">, sdk.LookArgs>,
	Same<Omit<Extract<SandboxRequest, { kind: "aim" }>, "id" | "kind">, sdk.AimArgs>,
	Same<Omit<Extract<SandboxRequest, { kind: "observe" }>, "id" | "kind">, sdk.ObserveArgs>,
	Same<Papercut, SdkPapercut>,
	Same<Omit<Extract<SandboxRequest, { kind: "heartbeat" }>, "id" | "kind">, sdk.HeartbeatArgs>,
	Same<SandboxResults, { [K in keyof sdk.BrokerRequests]: sdk.BrokerRequests[K]["result"] }>,
	Same<SandboxRequest["kind"], sdk.BrokerRequest["kind"]>,
] = [true, true, true, true, true, true, true, true, true];

void _sameContract;

export type { ErrorCode } from "../../mcsdk/src/refusal.ts";

export type { Refusal } from "../../mcsdk/src/refusal.ts";

export class ProtocolError extends TaggedError("ProtocolError")<Refusal & { id: string | null }> {}

export type Response<Results> = { id: string; ok: true; result: Results[keyof Results] } | { id: string | null; ok: false; error: Refusal };

const Identified = Type.Object({ id: RequestId }, { additionalProperties: true });

const Kinded = Type.Object({ kind: Type.String() }, { additionalProperties: true });

/** Where the first problem of `value` against `schema` is, as a JSON pointer: the bad property, a missing one or an extra one. */
const fieldOf = (schema: TObject, value: Json): string => {
	const [first] = Value.Errors(schema, value);

	if (first === undefined || first.instancePath !== "") return first?.instancePath ?? "";
	// SAFETY: TypeBox names the missing or extra properties of an object in these params.
	const { requiredProperties, additionalProperties } = first.params as { requiredProperties?: string[]; additionalProperties?: string[] };

	return `/${requiredProperties?.[0] ?? additionalProperties?.[0] ?? ""}`;
};

/** What the SDK adds to every request beside its id: when it sent it, in milliseconds since the epoch on the program's clock. A claim from inside the sandbox, which only labels the trace. */
const Sent = Type.Object({ sentAt: Type.Number() }, { additionalProperties: true });

/** A request as parsed: its kind's shape, and when the program says it sent it. */
export type Received<R> = R & { sentAt?: number };

/** A parser for one socket's closed set: JSON, then the schema of the request's kind. A refusal keeps the request's id when it had a usable one. */
const parserOf =
	<R extends { kind: string }>(schemas: ReadonlyMap<string, TObject>) =>
	(line: string): Result<Received<R>, ProtocolError> => {
		const raw = Result.try(() => JSON.parse(line));

		if (raw.isErr()) return Result.err(new ProtocolError({ code: "bad-json", message: "the line is not JSON", id: null }));
		const id = Value.Check(Identified, raw.value) ? raw.value.id : null;
		const sent = Value.Check(Sent, raw.value) ? raw.value : null;
		const { sentAt: _sentAt, ...stripped } = sent ?? {};
		const value = sent === null ? raw.value : stripped;

		if (!Value.Check(Kinded, value)) return Result.err(new ProtocolError({ code: "bad-request", message: "a request is an object with a kind", id }));
		const kind = value.kind;
		const schema = schemas.get(kind);

		if (schema === undefined) return Result.err(new ProtocolError({ code: "unknown-kind", message: `no request kind ${JSON.stringify(kind)}`, id }));

		if (!Value.Check(schema, value)) {
			const field = fieldOf(schema, value);

			return Result.err(new ProtocolError({ code: "bad-request", message: `the ${kind} request does not fit its schema at ${field}: ${explainFit(schema, value, field)}`, field, id }));
		}

		// SAFETY: the value fits the schema of its kind, one member of the union R is the static type of.
		const request = value as R;

		return Result.ok(sent === null ? request : { ...request, sentAt: sent.sentAt });
	};

export const SANDBOX_KINDS: readonly string[] = SANDBOX_SCHEMAS.map((schema) => schema.properties.kind.const);

export const parseSandboxRequest = parserOf<SandboxRequest>(new Map<string, TObject>(SANDBOX_SCHEMAS.map((schema) => [schema.properties.kind.const, schema])));

export const parseRuntimeRequest = parserOf<RuntimeRequest>(new Map<string, TObject>(RUNTIME_SCHEMAS.map((schema) => [schema.properties.kind.const, schema])));
