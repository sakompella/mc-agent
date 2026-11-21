import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import type { Image } from "./workspace-image.ts";

/** The format of the images a model is sent: PNG as the game and the files hold them, or JPEG at `quality` (1 to 100), which is smaller. */
export type FrameFormat = { readonly kind: "png" } | { readonly kind: "jpeg"; readonly quality: number };

/** A run spec's `agent.frame_format` and `agent.frame_quality`: the format of every model image in the run in place of its route's, and the JPEG quality. */
export type FrameSetting = { readonly format?: "png" | "jpeg" | undefined; readonly quality?: number | undefined };

/** Measured on 34 frames of 854x480 (`docs/results/2026-11-21-jpeg-frames.md`): 0.44 of the PNG's bytes at quality 80, where the hotbar's counts and a toast's text read as in the PNG. */
export const DEFAULT_JPEG_QUALITY = 80;

/** The routes whose model images are JPEG unless the run's spec says PNG: those with a tight limit on a request's bytes or images. */
const JPEG_ROUTES: ReadonlySet<string> = new Set(["cerebras"]);

/** The format of the images sent to a model on `route`: the spec's `format` where it names one, else the route's. */
export const frameFormatFor = (route: string, setting: FrameSetting = {}): FrameFormat =>
	(setting.format ?? (JPEG_ROUTES.has(route) ? "jpeg" : "png")) === "jpeg" ? { kind: "jpeg", quality: setting.quality ?? DEFAULT_JPEG_QUALITY } : { kind: "png" };

const jpegOf = async (image: Uint8Array, quality: number): Promise<string> => Buffer.from(await new Bun.Image(image).jpeg({ quality }).bytes()).toString("base64");

/**
 * The copy of `image` a model gets in `format`. A PNG becomes a JPEG when that is smaller: a screen of flat colours, such as the inventory, can be smaller as a PNG.
 * A JPEG, GIF or WebP stays as it is, and so does an image the encoder cannot read, for the provider to refuse as before. The file or frame the program has is not touched.
 */
export const modelImage = async (image: Image, format: FrameFormat): Promise<Image> => {
	if (format.kind === "png" || image.mimeType !== "image/png") return image;

	try {
		const data = await jpegOf(Buffer.from(image.data, "base64"), format.quality);

		return data.length < image.data.length ? { mimeType: "image/jpeg", data } : image;
	} catch {
		return image;
	}
};

const INLINE_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/**
 * How pi-durable's `read` prepares an image for the model in `format`, none for PNG, where its own path serves. As its own path does, an image of a type every provider takes inline goes through as it is
 * when it is within the limits, and `undefined` says it cannot be prepared. A PNG is a JPEG when that is smaller (`modelImage`), and a BMP, which providers do not take, is a JPEG. Nothing is resized.
 */
export const imageProcessorFor = (format: FrameFormat): ImageProcessor | undefined =>
	format.kind === "png"
		? undefined
		: {
				prepare: async (bytes, mimeType, limits) => {
					try {
						const { width, height } = await new Bun.Image(bytes).metadata();

						if (width > limits.maxWidth || height > limits.maxHeight) return undefined;
						const inline = INLINE_TYPES.has(mimeType);
						const data = Buffer.from(bytes).toString("base64");

						if (mimeType === "image/png" || !inline) {
							const jpeg = await jpegOf(bytes, format.quality);

							if (!inline || jpeg.length < data.length) return { data: jpeg, mimeType: "image/jpeg", convertedFrom: mimeType };
						}

						return data.length <= limits.maxBytes ? { data, mimeType } : undefined;
					} catch {
						return undefined;
					}
				},
			};
