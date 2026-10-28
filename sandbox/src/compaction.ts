import type { CompactionPolicy } from "@earendil-works/pi-durable";

/**
 * pi-durable's compaction thresholds for a conversation whose model accepts `maxInput` tokens of input (the model's `contextWindow`, which
 * `OPENAI_LIMITS` and `claude.ts` set to the input limit). The turn blocks on a compaction above `maxInput - reserveTokens`, with the
 * reserve, 128k at most, kept free for the answer and the summary request. Compaction starts in the background above 80% of `maxInput`, or
 * above 500k tokens where that is lower, and 40k of recent context is kept verbatim.
 */
export const compactionFor = (maxInput: number): CompactionPolicy => {
	const reserveTokens = Math.min(128_000, Math.floor(maxInput * 0.15));
	const backgroundStart = Math.min(500_000, Math.floor(maxInput * 0.8));

	return { enabled: true, reserveTokens, keepRecentTokens: Math.min(40_000, Math.floor(maxInput * 0.04)), backgroundTokens: maxInput - reserveTokens - backgroundStart };
};
