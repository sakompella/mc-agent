import type { ActionLatency } from "./action-latency.ts";
import type { ActionOutcome, GameAction, ProtocolError, Received, Refusal, Response, SandboxRequest } from "./protocol.ts";
import type { Json, TraceLine } from "./trace.ts";

/** One answer and how its trace line reads. `line` is the whole trace line of a request that is one. */
/** `latency`, for an applied game input, is how it went through the bridge, which its trace line waits for; the answer does not. */
export type Answered<Results> = {
	response: Response<Results>;
	kind: TraceLine["kind"];
	name: string;
	status: TraceLine["status"];
	attrs: Record<string, Json>;
	/** A refusal that is the stack's own limit, not the program's fault: it does not count toward the execution's refusal rate limit. */
	ownLimit?: true;
	line?: Omit<TraceLine, "run">;
	latency?: Promise<ActionLatency | null>;
};

export const refusalOf = <Results>(id: string | null, error: Refusal): Response<Results> => ({ id, ok: false, error });

export const refused = <Results>(id: string | null, error: Refusal, name: string): Answered<Results> => ({
	response: refusalOf(id, error),
	kind: "event",
	name,
	status: "refused",
	attrs: { ...error },
});

export const refusalFields = ({ code, message, field }: ProtocolError): Refusal => (field === undefined ? { code, message } : { code, message, field });

export const outcomeAttrs = (outcome: ActionOutcome): TraceLine["attrs"] => {
	if (outcome.ok) return { ...outcome.value };

	if (outcome.error.kind === "Busy" && outcome.error.reason !== undefined) return { error: outcome.error.kind, reason: outcome.error.reason };

	return { error: outcome.error.kind };
};

export const outcomeStatus = (outcome: ActionOutcome): TraceLine["status"] => (outcome.ok ? "ok" : outcome.error.kind === "ApplicationUnknown" ? "unknown" : "error");

/** A game action's or an observation's arguments in its trace line, with `sentAt`, when the program says it sent it. */
export const requestAttrs = ({ id, kind: _kind, ...rest }: Received<GameAction | Extract<SandboxRequest, { kind: "observe" }>>) => ({ request: id, ...rest });
