import { Result, TaggedError } from "better-result";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

const RequestId = Type.String({ minLength: 1, maxLength: 64 });

const Scalar = Type.Union([Type.String({ maxLength: 4096 }), Type.Number(), Type.Boolean(), Type.Null()]);

const Ping = Type.Object({ id: RequestId, kind: Type.Literal("ping") }, { additionalProperties: false });

const Log = Type.Object(
	{
		id: RequestId,
		kind: Type.Literal("log"),
		event: Type.String({ pattern: "^[a-z][a-z0-9_.-]{0,63}$" }),
		fields: Type.Optional(Type.Record(Type.String({ maxLength: 64 }), Scalar, { maxProperties: 32 })),
	},
	{ additionalProperties: false },
);

/**
 * Everything a sandboxed program may ask the broker. The set is closed: a kind that is not here is refused, and no kind starts a process or a container.
 * To add a kind: a schema here, its result in `Results`, and a case in `respond` (the compiler checks the last two).
 */
export const Request = Type.Union([Ping, Log]);

export type Request = Static<typeof Request>;

export type RequestKind = Request["kind"];

/** What the broker answers to each kind. */
export type Results = {
	ping: { pong: true };
	log: { seq: number };
};

export const KINDS: readonly string[] = [Ping, Log].map((schema) => schema.properties.kind.const);

export type ErrorCode = "bad-json" | "bad-request" | "unknown-kind" | "too-large" | "trace-failed";

export class ProtocolError extends TaggedError("ProtocolError")<{ code: ErrorCode; message: string; id: string | null }> {}

export type Response =
	| { id: string; ok: true; result: Results[RequestKind] }
	| { id: string | null; ok: false; error: { code: ErrorCode; message: string } };

const Identified = Type.Object({ id: RequestId }, { additionalProperties: true });

const Kinded = Type.Object({ kind: Type.String() }, { additionalProperties: true });

/** One request line: JSON, then the closed schema. A refusal keeps the request's id when it had a usable one. */
export const parseRequest = (line: string): Result<Request, ProtocolError> => {
	const raw = Result.try(() => JSON.parse(line));

	if (raw.isErr()) return Result.err(new ProtocolError({ code: "bad-json", message: "the line is not JSON", id: null }));
	const id = Value.Check(Identified, raw.value) ? raw.value.id : null;

	if (!Value.Check(Kinded, raw.value)) return Result.err(new ProtocolError({ code: "bad-request", message: "a request is an object with a kind", id }));

	if (!KINDS.includes(raw.value.kind)) return Result.err(new ProtocolError({ code: "unknown-kind", message: `no request kind ${JSON.stringify(raw.value.kind)}`, id }));

	return Value.Check(Request, raw.value) ? Result.ok(raw.value) : Result.err(new ProtocolError({ code: "bad-request", message: `the ${raw.value.kind} request does not fit its schema`, id }));
};
