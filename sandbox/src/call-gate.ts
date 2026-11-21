/**
 * Keeps a conversation's model call and a compaction summary request from being out at once, for a route whose rate limit a summary and a turn together would pass.
 * A call or summary that finds the other kind out waits until it ends. Each kind goes on as before among its own: turns of forks and subagents together, and summaries.
 * A conversation's call is held from `callStarts` to `callEnds` (or `callEnds` of an abort), and one conversation holds at most one.
 */
export const openCallGate = <Conversation>() => {
	const calls = new Set<Conversation>();
	let summaries = 0;
	let changed = Promise.withResolvers<void>();

	const settled = (): void => {
		changed.resolve();
		changed = Promise.withResolvers<void>();
	};

	const until = async (free: () => boolean, signal: AbortSignal | undefined): Promise<void> => {
		while (!free()) {
			signal?.throwIfAborted();
			await Promise.race([changed.promise, ...(signal === undefined ? [] : [new Promise<never>((_, rejected) => signal.addEventListener("abort", () => rejected(signal.reason), { once: true }))])]);
		}
	};

	return {
		/** Resolves once no summary request is out, with `conversation`'s call then out. Rejects when `signal` aborts first. */
		callStarts: async (conversation: Conversation, signal?: AbortSignal): Promise<void> => {
			await until(() => summaries === 0, signal);
			calls.add(conversation);
		},
		callEnds: (conversation: Conversation): void => {
			if (calls.delete(conversation)) settled();
		},
		/** Resolves once no call is out, with a summary request then out; the function it resolves with ends it. Rejects when `signal` aborts first. */
		summaryStarts: async (signal?: AbortSignal): Promise<() => void> => {
			await until(() => calls.size === 0, signal);
			summaries += 1;

			return () => {
				summaries -= 1;
				settled();
			};
		},
	};
};

/** What a summary request needs of the gate. */
export type CallGate = Pick<ReturnType<typeof openCallGate>, "summaryStarts">;
