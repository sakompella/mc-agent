import type { ContextView } from "@earendil-works/pi-durable";
import { transcriptParts } from "./compaction.ts";

/** The longest transcript a continued run carries, in characters, its summary apart: about 20k tokens, near what a compaction keeps verbatim. */
export const CARRY_MAX_CHARS = 80_000;

/**
 * The main conversation's context as the model sees it, as the plain-text transcript a continued run starts from: the head of the context, a compaction summary
 * when there was one, whole, then the newest messages after it that fit in `maxChars`, with a line for the older ones left out. No system messages, thinking or images; each tool result is cut at 2,000 characters.
 */
export const carriedTranscript = (view: Pick<ContextView, "head" | "contributions">, maxChars: number = CARRY_MAX_CHARS): string => {
	const headCount = view.head === undefined ? 0 : 1;
	const head = view.contributions.slice(0, headCount).flat().flatMap(transcriptParts);
	const rest = view.contributions.slice(headCount).flat().flatMap(transcriptParts);
	const kept: string[] = [];
	let length = 0;

	for (const part of rest.toReversed()) {
		if (length + part.length > maxChars) break;
		kept.unshift(part);
		length += part.length + 2;
	}

	const dropped = rest.length - kept.length;

	return [...head, ...(dropped > 0 ? [`[${dropped} older messages left out]`] : []), ...kept].join("\n\n");
};
