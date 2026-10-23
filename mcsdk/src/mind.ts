import type { AiOutcome, AiAnswer } from "./ai.ts";

export type ForkArgs = { task: string; tools?: readonly string[] };

export type ForkRequest = { kind: "mind.fork" } & ForkArgs;

export const mindMember = (call: (request: ForkRequest) => Promise<AiAnswer>) => Object.freeze({
	/** A separate conversation from the main conversation's committed history. Resolves when it calls fork_answer. */
	fork: async (args: ForkArgs): Promise<AiOutcome<string>> => {
		const answer = await call({ kind: "mind.fork", ...args });

		if (answer.ok) {
			// SAFETY: the broker returns text only for a successful fork answer.
			return { ok: true, value: answer.result as string };
		}

		const kind = answer.error.code === "bad-request" ? "BadArgument" : answer.error.code === "busy" ? "Busy" : answer.error.code === "execution-ended" ? "Cancelled" : answer.error.code === "client-gone" ? "ClientGone" : "ModelError";

		return { ok: false, error: { kind, message: answer.error.message } };
	},
});
