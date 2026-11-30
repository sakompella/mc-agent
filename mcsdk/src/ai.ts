import { Result } from "better-result";
import { refusalError, type Refusal } from "./refusal.ts";
import type { Ai, AiJson, AiOutcome, GenerateArgs, DecisionArgs, Decision, ForkArgs } from "./public-ai.ts";
import type { BrokerRequest } from "./public-broker.ts";

type AiRequest = Extract<BrokerRequest, { kind: "ai.generate" | "ai.decide" | "ai.fork" }>;

export type AiAnswer = { ok: true; result: unknown } | { ok: false; error: Refusal };

export const aiMember = (call: (request: AiRequest) => Promise<AiAnswer>): Ai => {
	const ask = async <T>(request: AiRequest): Promise<AiOutcome<T>> => {
		const answer = await call(request);

		// SAFETY: the broker returns an answer only once it fits the request: text without a schema, JSON checked against the schema with one.
		return answer.ok ? Result.ok(answer.result as T) : Result.err(refusalError(answer.error, "ai"));
	};

	return Object.freeze({
		generate: <S extends object = never>(args: Omit<GenerateArgs, "schema"> & { schema?: S }) => ask<[S] extends [never] ? string : AiJson>({ kind: "ai.generate", ...args }),
		decide: <C extends Record<string, string>>(args: DecisionArgs<C>) => ask<Decision<C>>({ kind: "ai.decide", ...args }),
		fork: <S extends object = never>(args: Omit<ForkArgs, "schema"> & { schema?: S }) => ask<[S] extends [never] ? string : AiJson>({ kind: "ai.fork", ...args }),
	});
};
