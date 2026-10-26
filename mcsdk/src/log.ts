import { Result } from "better-result";
import { refusalError, type Refusal } from "./refusal.ts";
import type { Log, LogFields, LogLevel, LogOutcome } from "./public.ts";

export type LogRequest = { kind: "log"; level: LogLevel; event: string; fields?: LogFields };

export const logMember = (send: (request: LogRequest) => Promise<{ ok: true; result: unknown } | { ok: false; error: Refusal }>): Log => {
	const write = async (level: LogLevel, event: string, fields?: LogFields): Promise<LogOutcome> => {
		const answer = await send({ kind: "log", level, event, fields });

		// SAFETY: the broker returns a trace span for log, and hello checked the protocol version.
		return answer.ok ? Result.ok(answer.result as { span: string }) : Result.err(refusalError(answer.error, "log"));
	};

	return Object.freeze({ info: (event, fields) => write("info", event, fields), warn: (event, fields) => write("warn", event, fields), error: (event, fields) => write("error", event, fields) });
};
