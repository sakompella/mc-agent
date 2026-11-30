import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ContextView, Conversation } from "@earendil-works/pi-durable";
import { writeFileSync } from "node:fs";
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

/** How often, at most, a main reply writes the transcript a continued run starts from: a crash loses at most this much of it. */
const CARRY_EVERY_MS = 30_000;

/** Writes the transcript a continued run starts from (`carriedTranscript`) into `path`, from the context of `conversation` as it was committed; a write asked for while one runs is that one. */
export const openCarry = (conversation: () => Conversation, path: string) => {
	let carriedAt = 0;
	let carrying: Promise<void> | null = null;

	const save = (): Promise<void> =>
		(carrying ??= conversation()
			.context(context)
			.then((view) => writeFileSync(path, `${carriedTranscript(view)}\n`, { mode: 0o600 }))
			.finally(() => {
				carrying = null;
			}));

	return {
		/** Writes it after a main reply at `end`, at most once per `CARRY_EVERY_MS`. */
		replied: (end: Date): void => {
			if (end.getTime() - carriedAt < CARRY_EVERY_MS) return;
			carriedAt = end.getTime();
			void save().catch((error: Error) => console.error(`main loop: carry export: ${error.message}`));
		},
		/** Writes it at the stop, after a write in progress. */
		last: (): Promise<void> => (carrying ?? Promise.resolve()).then(save),
	};
};
