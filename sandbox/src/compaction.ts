import type { CompactionPolicy } from "@earendil-works/pi-durable";

/**
 * pi-durable's compaction thresholds for a conversation whose model has `contextWindow` tokens, as shares of the window: for a 1M-token
 * window, 64k kept free for the answer, 40k of recent context kept verbatim, and background compaction from 120k below the blocking
 * threshold. pi-durable compacts in the background above `contextWindow - reserveTokens - backgroundTokens`, 81.6% of the window.
 */
export const compactionFor = (contextWindow: number): CompactionPolicy => {
	const share = (perMillion: number): number => Math.floor((contextWindow * perMillion) / 1_000_000);

	return { enabled: true, reserveTokens: share(64_000), keepRecentTokens: share(40_000), backgroundTokens: share(120_000) };
};
