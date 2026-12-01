import type { compactionFor } from "../../../sandbox/src/compaction.ts";
import type { Message, UserMessage } from "../../../sandbox/src/records.ts";

/** The words pi-durable wraps a summary in, as the user message that heads the context after a compaction (`placeSummary` in its `harness/compaction.js`). */
export const summaryMessage = (summary: string, timestamp: number): UserMessage => ({
	role: "user",
	content: [{ type: "text", text: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${summary}\n</summary>` }],
	timestamp,
});

/** A compaction of the replay: at the turn of message `at`, the messages before `cut` (from `from`, after the summary before them, if any) were summarized. */
export type Compaction = { readonly at: number; readonly from: number; readonly cut: number; readonly summarized: readonly Message[]; readonly summary: UserMessage; readonly summaryTokens: number };

/** What the model is sent before the turn of message `at`: the opening, the summary of `compaction` if any, then the messages from `start` up to `at`. Null where it would not fit. */
export type Window = { readonly at: number; readonly compaction: number | null; readonly start: number; readonly tokens: number } | { readonly at: number; readonly unfit: true };

export type ReplayInput = {
	readonly messages: readonly Message[];
	/** Each message's tokens in Inkling's request; Infinity for one it cannot be sent (an image). */
	readonly counts: readonly number[];
	/** The tokens of the opening (system prompt and tools) with an empty prompt's. */
	readonly openingTokens: number;
	/** The model's input limit and the harness's thresholds for it (`compactionFor`). */
	readonly window: number;
	readonly policy: ReturnType<typeof compactionFor>;
	/** How many turns after its start each compaction's summary lands, at most when the context would pass the blocking threshold first. */
	readonly delay: (compaction: number) => number;
	/** Summarizes `messages` (the older part, an earlier summary first) and answers the summary's text with its tokens as a message. */
	readonly summarize: (messages: readonly Message[], at: number) => Promise<{ readonly text: string; readonly tokens: number }>;
};

const sum = (counts: readonly number[], from: number, to: number): number => counts.slice(from, to).reduce((total, count) => total + count, 0);

/**
 * Where a compaction before the turn of message `at` cuts, as pi-durable's `selectCut` does: back from the newest message until `keep` tokens are kept, then at the
 * first user or assistant message at or after there. Undefined when nothing before it would be summarized.
 */
export const cutFor = (messages: readonly Message[], counts: readonly number[], from: number, at: number, keep: number): number | undefined => {
	let kept = 0;
	let index = at - 1;

	for (; index > from; index--) {
		kept += counts[index] ?? 0;

		if (kept >= keep) break;
	}

	const candidates = messages.slice(0, at).flatMap((message, position) => (position > from && (message.role === "user" || message.role === "assistant") ? [position] : []));
	const cut = candidates.find((candidate) => candidate >= index) ?? candidates.at(-1);

	return cut === undefined || cut <= from ? undefined : cut;
};

/**
 * The run replayed under Inkling's compaction: before each assistant message, a compaction starts once the context passes the background start, and its summary lands
 * `delay` turns later or before the context would pass the blocking threshold. Each summary is written from the messages before its cut only.
 */
export const replay = async (input: ReplayInput): Promise<{ readonly windows: Window[]; readonly compactions: Compaction[] }> => {
	const { messages, counts, policy } = input;
	const blocking = input.window - policy.reserveTokens;
	const backgroundStart = blocking - policy.backgroundTokens;
	const windows: Window[] = [];
	const compactions: Compaction[] = [];
	let start = 0;
	let pending: { readonly cut: number; readonly lands: number } | null = null;
	let turn = 0;

	const size = (at: number): number => input.openingTokens + (compactions.at(-1)?.summaryTokens ?? 0) + sum(counts, start, at);

	for (const [at, message] of messages.entries()) {
		if (message.role !== "assistant") continue;

		if (pending === null && size(at) > backgroundStart) {
			const cut = cutFor(messages, counts, start, at, policy.keepRecentTokens);

			if (cut !== undefined) pending = { cut, lands: turn + input.delay(compactions.length) };
		}

		if (pending !== null && (turn >= pending.lands || size(at) > blocking)) {
			const head = compactions.at(-1)?.summary;
			const summarized = [...(head === undefined ? [] : [head]), ...messages.slice(start, pending.cut)];
			const { text, tokens } = await input.summarize(summarized, at);

			compactions.push({ at, from: start, cut: pending.cut, summarized, summary: summaryMessage(text, message.timestamp), summaryTokens: tokens });
			start = pending.cut;
			pending = null;
		}

		const tokens = size(at);

		windows.push(Number.isFinite(tokens) && tokens <= blocking ? { at, compaction: compactions.length === 0 ? null : compactions.length - 1, start, tokens } : { at, unfit: true });
		turn += 1;
	}

	return { windows, compactions };
};
