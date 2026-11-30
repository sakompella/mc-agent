import type { JsonValue } from "@earendil-works/chord";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import type { TObject, TString } from "typebox";
import { imageProcessorFor } from "../frame-format.ts";
import { FRAMES_OFF_MESSAGE } from "../frames.ts";
import { spanId } from "../trace.ts";
import { type LoopContext, turnOf } from "./context.ts";
import { traceToolCall } from "./tool-call.ts";

/** One of pi's file tools as pi-durable ships it, its description saying where paths lead, and each call traced as a tool-call span with the path it named. */
const fileTool = <P extends TObject<{ path: TString }>, D extends JsonValue>(loop: LoopContext, registration: ToolRegistration<P, D>): ToolRegistration<P, D> => ({
	...registration,
	description: `${registration.description} It acts in the sandbox container as its user: a relative path resolves against /work, and an absolute one names any file the container lets it reach, /node_modules/mcsdk and /tmp included.`,
	execute: async (args, api, context) => {
		const start = new Date().toISOString();
		let ok = false;

		try {
			const result = await registration.execute(args, api, context);

			ok = result.isError !== true;

			return result;
		} finally {
			await traceToolCall(loop, { span: spanId(), name: registration.name, conversation: api.conversationId, start, ok, attrs: { path: args.path } });
		}
	},
});

/** `read` for a run with frames off: a file it would show as an image, which it tells by the file's content, is refused instead, and the refusal traced. */
const textRead = <P extends TObject<{ path: TString }>, D extends JsonValue>(loop: LoopContext, registration: ToolRegistration<P, D>): ToolRegistration<P, D> => ({
	...registration,
	description: `${registration.description} This run has frames off: an image file is refused.`,
	execute: async (args, api, context) => {
		const result = await registration.execute(args, api, context);

		if (!(result.output ?? []).some((block) => block.type === "image")) return result;
		const at = new Date().toISOString();

		await loop.options.runtime.trace({
			execution: null,
			span: spanId(),
			parent: turnOf(loop, api.conversationId),
			kind: "event",
			name: "frames-off",
			start: at,
			end: at,
			status: "refused",
			attrs: { tool: "read", path: args.path },
		});

		return { output: [{ type: "text", text: `FramesOff: ${args.path} is an image; ${FRAMES_OFF_MESSAGE}` }], isError: true };
	},
});

/** `read`, `write` and `edit`; `read` shows images in the run's frame format, or with frames off refuses them. */
export const fileTools = (loop: LoopContext) => {
	const { frames, frameFormat } = loop.options;

	return [
		fileTool(loop, frames === false ? textRead(loop, createReadTool()) : createReadTool({ images: imageProcessorFor(frameFormat ?? { kind: "png" }) })),
		fileTool(loop, createWriteTool()),
		fileTool(loop, createEditTool()),
	];
};
