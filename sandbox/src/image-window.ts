import type { Message, TextContent } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { Value } from "typebox/value";

/** How many of the newest image-bearing tool results keep their images in a request to the main loop's model: never more than `max`, and back to the newest `min` when one more would pass it. */
export const IMAGE_WINDOW = { min: 8, max: 16 } as const;

const DROP_STEP = IMAGE_WINDOW.max - IMAGE_WINDOW.min + 1;

const PathArgument = Type.Object({ path: Type.String() });

/**
 * The messages as the model gets them: the newest tool results with images keep them, between `IMAGE_WINDOW.min` and `IMAGE_WINDOW.max` of them, and each image of an older one becomes a line naming the file and when it was read.
 * Images are dropped `DROP_STEP` results at a time, so the prefix the provider caches changes once per `DROP_STEP` new images, not with each.
 */
export const windowImages = (messages: readonly Message[]): readonly Message[] => {
	const bearing = messages.flatMap((message, index) => (message.role === "toolResult" && message.content.some((block) => block.type === "image") ? [index] : []));
	const dropped = new Set(bearing.slice(0, Math.max(0, DROP_STEP * Math.floor((bearing.length - IMAGE_WINDOW.min) / DROP_STEP))));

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
