import type { Context, Models } from "@earendil-works/pi-ai";

/** What agent code and the main conversation are told when a run with frames off refuses an image. */
export const FRAMES_OFF_MESSAGE =
	"this run has frames off: no image of the game screen or any other image reaches agent code or a model. A run's frames switch is fixed when it starts. Observations, helper reads and text files work as usual";

/** What the main conversation is told when its model, which takes no image input, reads an image file. */
export const NO_IMAGE_INPUT_MESSAGE =
	"this run's model takes no image input, so no image reaches it. Agent code still gets the game's frames, and `mcsdk.ai.generate` can send images to a model alias that takes them";

/** The section of the workspace's HARNESS.md for a run whose main loop's model takes no image input. */
export const NO_IMAGE_INPUT_DOC =
	"This run's model takes no image input. `read` reads text files and refuses image files, in the main conversation, its forks and its task children. Agent code still gets the game's frames: `observe` gives each frame's `png`, and `mcsdk.ai.generate` can send one to an alias whose model takes images.";

/** The section of the workspace's HARNESS.md for a run with frames off. */
export const FRAMES_OFF_DOC =
	"This run has frames off. `observe` gives each frame's id, its size and every text read the run has on, but no image: `png` is absent, and `pixels: true` is refused. `mcsdk.ai.generate` and `mcsdk.ai.decide` refuse `images`. `read` reads text files and refuses image files. A death's message names no frame. The README's parts on looking at a frame do not apply.";

/** An invariant of a frames-off run broke: a model request carried an image. */
export class ImageInRequest extends Error {
	constructor(route: string) {
		super(`frames off: a model request (${route}) carried an image; nothing was sent`);
	}
}

const hasImage = (context: Context): boolean =>
	context.messages.some((message) => message.role !== "assistant" && Array.isArray(message.content) && message.content.some((block) => block.type === "image"));

/**
 * `models` for a run with frames off: each request is checked as it leaves for the model, and one that carries an image block throws `ImageInRequest` before it is sent.
 * Every model call of the run goes through them: the main conversation's turns and summaries, the forks', and the SDK's.
 */
export const imageFree = (models: Models): Models => {
	const checked = (route: string, context: Context): void => {
		if (hasImage(context)) throw new ImageInRequest(route);
	};

	return Object.create(models, {
		stream: {
			value: (...request: Parameters<Models["stream"]>) => {
				checked("stream", request[1]);

				return models.stream(...request);
			},
		},
		streamSimple: {
			value: (...request: Parameters<Models["streamSimple"]>) => {
				checked("stream", request[1]);

				return models.streamSimple(...request);
			},
		},
		complete: {
			value: async (...request: Parameters<Models["complete"]>) => {
				checked("complete", request[1]);

				return models.complete(...request);
			},
		},
		completeSimple: {
			value: async (...request: Parameters<Models["completeSimple"]>) => {
				checked("complete", request[1]);

				return models.completeSimple(...request);
			},
		},
		classify: {
			value: async (...request: Parameters<Models["classify"]>) => {
				if ((request[1].images ?? []).length > 0) throw new ImageInRequest("classify");

				return models.classify(...request);
			},
		},
	});
};
