import type { Message } from "@earendil-works/pi-ai";

export const OMITTED_FRAME = "[earlier frame omitted]";

type Block = { type: string };
const isImage = (block: Block): boolean => block.type === "image";

/**
 * Replace every image but the newest `keep` with a short text. Everything else, including order, stays.
 * Used in `beforeRequest`, so the stored transcript keeps every frame and only the request shrinks.
 */
export function keepRecentFrames(messages: readonly Message[], keep: number): Message[] {
	let seen = 0;
	const result: Message[] = [];
	for (const message of [...messages].reverse()) {
		if ((message.role !== "user" && message.role !== "toolResult") || typeof message.content === "string") {
			result.push(message);
			continue;
		}
		const content = [...message.content].reverse().map((block) => {
			if (!isImage(block)) return block;
			seen += 1;
			return seen <= keep ? block : { type: "text" as const, text: OMITTED_FRAME };
		});
		result.push({ ...message, content: content.reverse() } as Message);
	}
	return result.reverse();
}
