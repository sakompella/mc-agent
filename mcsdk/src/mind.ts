import { refusalError } from "./refusal.ts";
import type { AiOutcome, Mind, ForkArgs } from "./public.ts";
import type { AiAnswer } from "./ai.ts";

export type ForkRequest = { kind: "mind.fork" } & ForkArgs;

export const mindMember = (call: (request: ForkRequest) => Promise<AiAnswer>): Mind => Object.freeze({
	/** A separate conversation from the main conversation's committed history. Resolves when it calls fork_answer. */
	fork: async (args: ForkArgs): Promise<AiOutcome<string>> => {
		const answer = await call({ kind: "mind.fork", ...args });

		if (answer.ok) {
			// SAFETY: the broker returns text only for a successful fork answer.
			return { ok: true, value: answer.result as string };
		}

		return { ok: false, error: refusalError(answer.error, "ai") };
	},
});
