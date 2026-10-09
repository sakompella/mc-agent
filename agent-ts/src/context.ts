import type { Message } from "@earendil-works/pi-ai";

export const OMITTED_FRAME = "[earlier frame omitted]";

/** At most `max` frames stay in a request. When it would be more, the oldest ones go in steps of `batch`. */
export type FrameWindow = { max: number; batch: number };

type Block = { type: string };
const isImage = (block: Block): boolean => block.type === "image";
const blocksOf = (message: Message): Block[] | null =>
	(message.role === "user" || message.role === "toolResult") && typeof message.content !== "string" ? (message.content as Block[]) : null;

const countImages = (messages: readonly Message[]): number => messages.reduce((sum, message) => sum + (blocksOf(message)?.filter(isImage).length ?? 0), 0);

/**
 * How many of the oldest frames a request leaves out. It is a step function of the frame count, so the request prefix
 * stays byte-identical for `batch` turns in a row and the provider's prompt cache keeps hitting. Dropping the oldest
 * frame on every turn would change the prefix on every turn.
 */
export function omittedFrames(total: number, window: FrameWindow): number {
	if (total <= window.max) return 0;
	return Math.min(total - 1, window.batch * Math.ceil((total - window.max) / window.batch));
}

/**
 * Replace the oldest frames with a short text, as many as `omittedFrames` says. Everything else, including order, stays.
 * Used in `beforeRequest`: the stored transcript is never edited, only the request shrinks.
 */
export function elideOldFrames(messages: readonly Message[], window: FrameWindow): Message[] {
	let toOmit = omittedFrames(countImages(messages), window);
	if (toOmit === 0) return [...messages];
	return messages.map((message) => {
		const blocks = blocksOf(message);
		if (toOmit === 0 || blocks === null) return message;
		const content = blocks.map((block) => {
			if (!isImage(block) || toOmit === 0) return block;
			toOmit -= 1;
			return { type: "text" as const, text: OMITTED_FRAME };
		});
		return { ...message, content } as Message;
	});
}
