import type { JsonValue } from "@earendil-works/chord";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import type { TObject, TString } from "typebox";
import { imageProcessorFor } from "../frame-format.ts";
import { FRAMES_OFF_MESSAGE, NO_IMAGE_INPUT_MESSAGE } from "../frames.ts";
import { spanId } from "../trace.ts";
import { type LoopContext, turnOf } from "./context.ts";
import { traceToolCall } from "./tool-call.ts";

/** A file tool's description, saying where paths lead. */
const pathsDescribed = (description: string): string =>
	`${description} It acts in the sandbox container as its user: a relative path resolves against /work, and an absolute one names any file the container lets it reach, /node_modules/mcsdk and /tmp included.`;

/** One of pi's file tools as pi-durable ships it, its description saying where paths lead, and each call traced as a tool-call span with the path it named. */
const fileTool = <P extends TObject<{ path: TString }>, D extends JsonValue>(loop: LoopContext, registration: ToolRegistration<P, D>): ToolRegistration<P, D> => ({
	...registration,
	description: pathsDescribed(registration.description),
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

/** Why `read` refuses image files: the run has frames off, or the main loop's model takes no image input. Each names its trace event and the refusal's first word. */
const IMAGE_REFUSALS = {
	"frames-off": { error: "FramesOff", described: "This run has frames off: an image file is refused.", says: FRAMES_OFF_MESSAGE },
	"no-image-input": { error: "NoImageInput", described: "This model takes no image input: an image file is refused.", says: NO_IMAGE_INPUT_MESSAGE },
} as const;

type ImageRefusal = keyof typeof IMAGE_REFUSALS;

/** `read`'s description when it refuses images for `why`. */
const refusingDescription = (description: string, why: ImageRefusal): string => `${description} ${IMAGE_REFUSALS[why].described}`;

/** `read` that refuses a file it would show as an image, which it tells by the file's content, for `why`, and traces the refusal. */
const textRead = <P extends TObject<{ path: TString }>, D extends JsonValue>(loop: LoopContext, registration: ToolRegistration<P, D>, why: ImageRefusal): ToolRegistration<P, D> => ({
	...registration,
	description: refusingDescription(registration.description, why),
	execute: async (args, api, context) => {
		const result = await registration.execute(args, api, context);

		if (!(result.output ?? []).some((block) => block.type === "image")) return result;
		const at = new Date().toISOString();

		await loop.options.runtime.trace({
			execution: null,
			span: spanId(),
			parent: turnOf(loop, api.conversationId),
			kind: "event",
			name: why,
			start: at,
			end: at,
			status: "refused",
			attrs: { tool: "read", path: args.path },
		});

		return { output: [{ type: "text", text: `${IMAGE_REFUSALS[why].error}: ${args.path} is an image; ${IMAGE_REFUSALS[why].says}` }], isError: true };
	},
});

const refusalOf = (frames: boolean | undefined, seesImages: boolean): ImageRefusal | null => {
	if (frames === false) return "frames-off";

	return seesImages ? null : "no-image-input";
};

/**
 * `read`, `write` and `edit`; `read` shows images in the run's frame format, or refuses them with frames off or when the main loop's model takes no image input (`seesImages` false).
 * Forks and task children use the main loop's model and these tools.
 */
export const fileTools = (loop: LoopContext, seesImages: boolean) => {
	const { frames, frameFormat } = loop.options;
	const refusal = refusalOf(frames, seesImages);

	return [
		fileTool(loop, refusal === null ? createReadTool({ images: imageProcessorFor(frameFormat ?? { kind: "png" }) }) : textRead(loop, createReadTool(), refusal)),
		fileTool(loop, createWriteTool()),
		fileTool(loop, createEditTool()),
	];
};

/** The names, descriptions and parameters `fileTools` declares for a run with `frames` whose main loop's model sees images or not. */
export const fileToolDeclarations = (frames: boolean, seesImages: boolean) => {
	const refusal = refusalOf(frames, seesImages);
	const read = createReadTool();

	return [{ ...read, description: refusal === null ? read.description : refusingDescription(read.description, refusal) }, createWriteTool(), createEditTool()].map((tool) => ({
		name: tool.name,
		description: pathsDescribed(tool.description),
		parameters: tool.parameters,
	}));
};
