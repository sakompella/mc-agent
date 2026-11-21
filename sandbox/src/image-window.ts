import type { Message, TextContent } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { Value } from "typebox/value";

/** How many of the newest image-bearing tool results since the last compaction keep their images in a request to the main loop's model: never more than `max`, and back to the newest `min` when one more would pass it. */
export const IMAGE_WINDOW = { min: 8, max: 64 } as const;

type ImageWindow = { readonly min: number; readonly max: number };

/** `IMAGE_WINDOW` cut down to a route that takes `requestImages` images in a request at most (`requestImagesOf`). */
export const imageWindowFor = (requestImages: number): ImageWindow => {
	const max = Math.min(IMAGE_WINDOW.max, requestImages);

	return { min: Math.min(IMAGE_WINDOW.min, max), max };
};

/** The bytes of a request's text, its system prompt, tools and messages, per token of the model's input limit, at the most: about 4.4 were measured, JSON escaping included. */
const TEXT_BYTES_PER_TOKEN = 6;

/** The bytes of images a request may carry to a model with `contextWindow` tokens of input on a route that takes `requestBytes` in a request: the limit less what a full context's text takes. */
export const imageBytesFor = (requestBytes: number, contextWindow: number): number => Math.max(0, requestBytes - TEXT_BYTES_PER_TOKEN * contextWindow);

const PathArgument = Type.Object({ path: Type.String() });

const imageBytes = (message: Message): number => (message.role === "toolResult" ? message.content.reduce((bytes, block) => bytes + (block.type === "image" ? block.data.length : 0), 0) : 0);

/**
 * How many of `sizes`, the bytes of the image-bearing results in order, lose their images to keep the rest within `budget`: replayed one result
 * at a time, each result that takes the kept ones over the budget drops the oldest until they take half of it at most, and never the newest.
 * A result's decision depends only on the results before it, so a later request drops the same ones and more.
 */
const overBudget = (sizes: readonly number[], budget: number): number => {
	let cut = 0;
	let kept = 0;

	sizes.forEach((size, index) => {
		kept += size;

		if (kept <= budget) return;

		while (cut < index && kept > budget / 2) {
			kept -= sizes[cut] ?? 0;
			cut += 1;
		}
	});

	return cut;
};

/**
 * The messages as the model gets them, with at most `budget` bytes of images (`imageBytesFor`). A tool result from before the last compaction
 * loses its images: a compaction puts its summary first, stamped after the results it keeps, so those are the results older than the first
 * message. Of the newer ones, the newest keep theirs, between `bounds.min` and `bounds.max` of them, and fewer where their bytes
 * pass the budget, down to half of it. Each dropped image becomes a line naming the file and when it was read. A compaction changes the prefix
 * the provider caches anyway, and the window drops `bounds.max - bounds.min + 1` results, or half the budget, at a time, so the cached prefix changes once per
 * compaction and once per that many new images or half a budget of new bytes, not with each.
 */
export const windowImages =
	(budget: number, bounds: ImageWindow = IMAGE_WINDOW) =>
	(messages: readonly Message[]): readonly Message[] => {
		const start = messages.find((message) => message.role !== "system")?.timestamp ?? 0;

		const bearing = messages.flatMap((message, index) => {
			const bytes = imageBytes(message);

			return bytes > 0 ? [{ index, bytes, older: message.timestamp < start }] : [];
		});

		const older = bearing.filter(({ older }) => older);
		const newer = bearing.filter(({ older }) => !older);
		const dropStep = bounds.max - bounds.min + 1;
		const byCount = Math.max(0, dropStep * Math.floor((newer.length - bounds.min) / dropStep));

		const byBytes = overBudget(
			newer.map(({ bytes }) => bytes),
			budget,
		);

		const dropped = new Set([...older, ...newer.slice(0, Math.max(byCount, byBytes))].map(({ index }) => index));

		if (dropped.size === 0) return messages;

		const paths = new Map(
			messages.flatMap((message) =>
				message.role === "assistant"
					? message.content.flatMap((block) => (block.type === "toolCall" && Value.Check(PathArgument, block.arguments) ? [[block.id, block.arguments.path] as const] : []))
					: [],
			),
		);

		return messages.map((message, index) => {
			if (message.role !== "toolResult" || !dropped.has(index)) return message;

			const placeholder: TextContent = {
				type: "text",
				text: `[image ${paths.get(message.toolCallId) ?? message.toolName} read at ${new Date(message.timestamp).toISOString().slice(11, 19)}, dropped from context; read it again to see it]`,
			};

			return { ...message, content: message.content.map((block) => (block.type === "image" ? placeholder : block)) };
		});
	};
