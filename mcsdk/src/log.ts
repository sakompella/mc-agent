import type { PlumbingError } from "./types.ts";

export type LogFields = Readonly<Record<string, string | number | boolean | null>>;

export type LogLevel = "info" | "warn" | "error";

export type LogRequest = { kind: "log"; level: LogLevel; event: string; fields?: LogFields };

export type LogOutcome = { ok: true; value: { span: string } } | { ok: false; error: PlumbingError | { kind: "Quota"; message: string } };

/** An event name, optional scalar fields, and the broker's trace span or refusal. */
export type Log = Readonly<Record<LogLevel, (event: string, fields?: LogFields) => Promise<LogOutcome>>>;

export const logMember = (send: (request: LogRequest) => Promise<{ ok: true; result: unknown } | { ok: false; error: { code: string; message: string; field?: string } }>): Log => {
	const write = async (level: LogLevel, event: string, fields?: LogFields): Promise<LogOutcome> => {
		const answer = await send({ kind: "log", level, event, fields });

		if (answer.ok) {
			// SAFETY: the broker returns a trace span for log, and hello checked the protocol version.
			return { ok: true, value: answer.result as { span: string } };
		}

		switch (answer.error.code) {
			case "bad-request": return { ok: false, error: { kind: "BadArgument", phase: "validation", field: (answer.error.field ?? "").replace(/^\//, ""), message: answer.error.message } };
			case "busy": return { ok: false, error: { kind: "Busy", phase: "dispatch" } };
			case "quota": return { ok: false, error: { kind: "Quota", message: answer.error.message } };
			case "client-gone": return { ok: false, error: { kind: "ClientGone", phase: "dispatch" } };
			case "execution-ended": return { ok: false, error: { kind: "Cancelled", phase: "ownership", reason: "control-lost" } };
			default: throw new Error(`mcsdk: the broker refused a log: ${answer.error.code}`);
		}
	};

	return Object.freeze({ info: (event, fields) => write("info", event, fields), warn: (event, fields) => write("warn", event, fields), error: (event, fields) => write("error", event, fields) });
};
