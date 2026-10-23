import type { Static, TSchema } from "typebox";

export type AiJson = string | number | boolean | null | readonly AiJson[] | { readonly [key: string]: AiJson };

export type AiError = { kind: "BadArgument" | "UnknownAlias" | "UnknownFrame" | "SpendCap" | "Busy" | "ModelError" | "ClientGone" | "Cancelled"; message: string };

export type AiOutcome<T> = { ok: true; value: T } | { ok: false; error: AiError };

export type GenerateArgs = { model: string; prompt: string; images?: readonly string[]; schema?: object };

export type DecisionArgs<C extends Record<string, string> = Record<string, string>> = { model: string; prompt: string; images?: readonly string[]; choices: C };

export type Decision<C extends Record<string, string> = Record<string, string>> = { choice: keyof C & string; probabilities: { [K in keyof C]: number } };

export type AiRequest = ({ kind: "llm.generate" } & GenerateArgs) | ({ kind: "decision.query" } & DecisionArgs);

export type AiAnswer = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };

const errors = { "bad-request": "BadArgument", "unknown-alias": "UnknownAlias", "unknown-frame": "UnknownFrame", "spend-cap": "SpendCap", busy: "Busy", "model-error": "ModelError", "client-gone": "ClientGone", "execution-ended": "Cancelled" } satisfies Record<string, AiError["kind"]>;

export const aiMembers = (call: (request: AiRequest) => Promise<AiAnswer>) => {
	const ask = async <T>(request: AiRequest): Promise<AiOutcome<T>> => {
		const answer = await call(request);

		if (!answer.ok) {
			const kind = Object.entries(errors).find(([code]) => code === answer.error.code)?.[1] ?? "ModelError";

			return { ok: false, error: { kind, message: answer.error.message } };
		}

		// SAFETY: the broker validates model answers before returning this protocol's result.
		return { ok: true, value: answer.result as T };
	};

	return {
		llm: Object.freeze({ generate: <S extends TSchema = never>(args: Omit<GenerateArgs, "schema"> & { schema?: S }) => ask<[S] extends [never] ? string : Static<S>>({ kind: "llm.generate", ...args }) }),
		decision: Object.freeze({ query: <C extends Record<string, string>>(args: DecisionArgs<C>) => ask<Decision<C>>({ kind: "decision.query", ...args }) }),
	};
};
