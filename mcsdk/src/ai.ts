import { refusalError, type Refusal } from "./refusal.ts";
import type { Mcsdk, AiJson, AiOutcome, GenerateArgs, DecisionArgs, Decision } from "./public.ts";

export type { AiJson, ImageProblem, AiError, ModelImage, AiOutcome, GenerateArgs, DecisionArgs, Decision } from "./public.ts";

export type AiRequest = ({ kind: "llm.generate" } & GenerateArgs) | ({ kind: "decision.query" } & DecisionArgs);

export type AiAnswer = { ok: true; result: unknown } | { ok: false; error: Refusal };

export const aiMembers = (call: (request: AiRequest) => Promise<AiAnswer>): Pick<Mcsdk, "llm" | "decision"> => {
	const ask = async <T>(request: AiRequest): Promise<AiOutcome<T>> => {
		const answer = await call(request);

		if (!answer.ok) return { ok: false, error: refusalError(answer.error, "ai") };

		// SAFETY: the broker validates model answers before returning this protocol's result.
		return { ok: true, value: answer.result as T };
	};

	return {
		llm: Object.freeze({ generate: <S extends object = never>(args: Omit<GenerateArgs, "schema"> & { schema?: S }) => ask<[S] extends [never] ? string : AiJson>({ kind: "llm.generate", ...args }) }),
		decision: Object.freeze({ query: <C extends Record<string, string>>(args: DecisionArgs<C>) => ask<Decision<C>>({ kind: "decision.query", ...args }) }),
	};
};
