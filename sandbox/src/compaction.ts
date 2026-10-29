import type { AssistantMessage, Models } from "@earendil-works/pi-ai";
import type { CompactionPolicy } from "@earendil-works/pi-durable";
import type { CompactionSettings } from "../../liveeval/src/run-spec.ts";

/**
 * pi-durable's compaction thresholds for a conversation whose model accepts `maxInput` tokens of input (the model's `contextWindow`, which
 * `OPENAI_LIMITS` and `claude.ts` set to the input limit). The turn blocks on a compaction above `maxInput - reserveTokens`, with the
 * reserve, 128k at most, kept free for the answer and the summary request. Compaction starts in the background above 80% of `maxInput`, or
 * above 500k tokens where that is lower, and 40k of recent context is kept verbatim. A run spec's `compaction` replaces each of the three it names.
 */
export const compactionFor = (maxInput: number, settings: CompactionSettings = {}): CompactionPolicy => {
	const reserveTokens = settings.reserve_tokens ?? Math.min(128_000, Math.floor(maxInput * 0.15));
	const backgroundStart = settings.background_start_tokens ?? Math.min(500_000, Math.floor(maxInput * 0.8));
	const keepRecentTokens = settings.keep_recent_tokens ?? Math.min(40_000, Math.floor(maxInput * 0.04));

	return { enabled: true, reserveTokens, keepRecentTokens, backgroundTokens: maxInput - reserveTokens - backgroundStart };
};

/** A summary request pi-durable made to the model, once it settled. */
export interface SummaryCall {
	readonly message: AssistantMessage;
	readonly start: Date;
	readonly end: Date;
}

/**
 * `models` that report each summary request. pi-durable asks `completeSimple` for nothing but a compaction's summary (a turn streams),
 * and keeps the spend of those requests out of the conversation's entries, so the trace would not see them otherwise.
 */
export const reportingSummaries = (models: Models, onSummary: (call: SummaryCall) => Promise<void>): Models =>
	Object.create(models, {
		completeSimple: {
			value: async (...request: Parameters<Models["completeSimple"]>): Promise<AssistantMessage> => {
				const start = new Date();
				const message = await models.completeSimple(...request);

				await onSummary({ message, start, end: new Date() });

				return message;
			},
		},
	});
