import { Result } from "better-result";
import { Value } from "typebox/value";
import { ImageFileRef } from "./ai-protocol.ts";
import type { Observation } from "../../mcsdk/src/public.ts";
import type { ImageProblem, ModelImage } from "../../mcsdk/src/public-ai.ts";
import type { Refusal } from "./protocol.ts";
import { type Image, type ImageRead, MAX_IMAGE_BYTES, type WorkspaceImagePath, workspaceImagePath } from "./workspace-image.ts";

export const KEPT_FRAMES = 128;

/** How many of the run's newest death screens' frames stay nameable however many frames are observed after them. */
export const KEPT_DEATH_FRAMES = 16;

const PROBLEM_TEXT: Record<ImageProblem, string> = {
	"outside-workspace": "the path is not below /work",
	symlink: "the file or a directory on its way is a symlink",
	missing: "no file has this path",
	"not-a-file": "the path is not a regular file",
	"not-an-image": "the file is not a PNG or JPEG",
	"too-large": `the file is larger than ${MAX_IMAGE_BYTES} bytes`,
	unreadable: "the broker could not read the file",
};

/**
 * The images agent code may name: the run's newest frames, which the broker remembers as it observes them, the newest death screens' frames, which it keeps however many frames come after them,
 * and PNG and JPEG files in the workspace, which `read` reads from the host side.
 * `resolve` gives one as a model takes it, or the refusal of a frame that is neither recent nor kept or a file that is not a readable image.
 */
export const createImages = (read: (path: WorkspaceImagePath) => Promise<ImageRead>) => {
	const frames = new Map<string, string>();
	const kept = new Map<string, string>();

	return {
		remember: (observation: Observation): void => {
			if (observation.png === undefined) return;
			frames.set(observation.frame, observation.png);

			if (frames.size > KEPT_FRAMES) frames.delete(frames.keys().next().value ?? "");
		},
		keep: (observation: Observation): void => {
			if (observation.png === undefined) return;
			kept.set(observation.frame, observation.png);

			if (kept.size > KEPT_DEATH_FRAMES) kept.delete(kept.keys().next().value ?? "");
		},
		resolve: async (ref: ModelImage): Promise<Result<Image, Refusal>> => {
			if (!Value.Check(ImageFileRef, ref)) {
				const data = frames.get(ref) ?? kept.get(ref);

				return data === undefined
					? Result.err({ code: "unknown-frame", message: "the frame id was not returned by observe in this run or is no longer retained" })
					: Result.ok({ mimeType: "image/png", data });
			}

			const path = workspaceImagePath(ref.path);
			const got = path.isOk() ? await read(path.value) : { ok: false as const, reason: path.error };

			return got.ok ? Result.ok(got.image) : Result.err({ code: "bad-image", reason: got.reason, message: `${ref.path}: ${PROBLEM_TEXT[got.reason]}` });
		},
	};
};

export type Images = ReturnType<typeof createImages>;
