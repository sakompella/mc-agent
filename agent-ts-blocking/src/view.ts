import type { ImageContent, Message } from "@earendil-works/pi-ai";
import type { Action } from "./controls.ts";
import { MEMORY_STEPS } from "./prompt.ts";
import type { StepDetails } from "./tools.ts";

/** What the model is shown for one decision: the objective, the newest frame and its own last steps. Nothing else. */
export type EpisodeView = { objective: string; frame: ImageContent; memory: Action[] };

const isStep = (details: unknown): details is StepDetails => typeof details === "object" && details !== null && (details as { kind?: unknown }).kind === "step";

/**
 * Reads the view off the durable transcript, so a resumed episode shows the same thing a live one does.
 * Only steps that ran count as memory: a dropped decision or a failed call is not in it, as in Python.
 */
export function episodeView(messages: readonly Message[]): EpisodeView {
	const first = messages.find((m) => m.role === "user");
	const blocks = typeof first?.content === "string" ? [{ type: "text" as const, text: first.content }] : (first?.content ?? []);
	const objective = blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
	let frame: ImageContent | undefined;
	const memory: Action[] = [];
	for (const message of messages) {
		if (message.role === "user" || message.role === "toolResult") {
			for (const block of typeof message.content === "string" ? [] : message.content) if (block.type === "image") frame = block;
		}
		if (message.role === "toolResult" && isStep(message.details)) {
			const d = message.details;
			if (!d.dropped && d.error === null && d.control !== "done") memory.push({ control: d.control, amount: d.amount, reason: d.reason } as Action);
		}
	}
	if (frame === undefined) throw new Error("the transcript has no frame");
	return { objective, frame, memory: memory.slice(-MEMORY_STEPS) };
}
