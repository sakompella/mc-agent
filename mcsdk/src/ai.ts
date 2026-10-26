import { Result } from "better-result";
import { refusalError, type Refusal } from "./refusal.ts";
import type { Ai, AiJson, AiOutcome, GenerateArgs, DecisionArgs, Decision, ForkArgs } from "./public.ts";

export type AiRequest = ({ kind: "ai.generate" } & GenerateArgs) | ({ kind: "ai.decide" } & DecisionArgs) | ({ kind: "ai.fork" } & ForkArgs);

export type AiAnswer = { ok: true; result: unknown } | { ok: false; error: Refusal };

export const aiMember = (call: (request: AiRequest) => Promise<AiAnswer>): Ai => {
	const ask = async <T>(request: AiRequest): Promise<AiOutcome<T>> => {
		const answer = await call(request);

		// SAFETY: the broker validates model answers, and returns text only for a fork's answer, before returning this protocol's result.
		return answer.ok ? Result.ok(answer.result as T) : Result.err(refusalError(answer.error, "ai"));
	};

	return Object.freeze({
		generate: <S extends object = never>(args: Omit<GenerateArgs, "schema"> & { schema?: S }) => ask<[S] extends [never] ? string : AiJson>({ kind: "ai.generate", ...args }),
		decide: <C extends Record<string, string>>(args: DecisionArgs<C>) => ask<Decision<C>>({ kind: "ai.decide", ...args }),
		fork: (args: ForkArgs) => ask<string>({ kind: "ai.fork", ...args }),
	});
};
