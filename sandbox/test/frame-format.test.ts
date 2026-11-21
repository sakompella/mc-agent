import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, type Context } from "@earendil-works/pi-ai";
import { DEFAULT_IMAGE_LIMITS } from "@earendil-works/pi-durable/tools";
import { PNG } from "pngjs";
import { createAi, type ModelAlias } from "../src/ai.ts";
import type { AiRequest } from "../src/ai-protocol.ts";
import { DEFAULT_JPEG_QUALITY, type FrameSetting, frameFormatFor, imageProcessorFor, modelImage } from "../src/frame-format.ts";
import { createImages } from "../src/images.ts";
import type { Image } from "../src/workspace-image.ts";
import { tempRun } from "./support.ts";

const FRAME_PNG = new Uint8Array(readFileSync(join(import.meta.dir, "fixtures", "frame.png")));

const FRAME: Image = { mimeType: "image/png", data: Buffer.from(FRAME_PNG).toString("base64") };

const JPEG_START = [0xff, 0xd8, 0xff];

const isJpeg = (data: string): boolean => Buffer.from(data, "base64").subarray(0, 3).equals(Buffer.from(JPEG_START));

/** A PNG of one-pixel black and white stripes: it packs into a few hundred bytes as a PNG and into kilobytes as a JPEG. */
const stripes = (): Image => {
	const png = new PNG({ width: 128, height: 128 });

	for (let y = 0; y < 128; y++) for (let x = 0; x < 128; x++) png.data.set([y % 2 === 0 ? 255 : 0, y % 2 === 0 ? 255 : 0, y % 2 === 0 ? 255 : 0, 255], (y * 128 + x) * 4);

	return { mimeType: "image/png", data: PNG.sync.write(png).toString("base64") };
};

/** A 2x2 24-bit BMP. */
const bmp = (): Uint8Array => {
	const rows = Buffer.alloc(16, 0x80);
	const head = Buffer.alloc(54);

	head.write("BM");
	head.writeUInt32LE(54 + rows.length, 2);
	head.writeUInt32LE(54, 10);
	head.writeUInt32LE(40, 14);
	head.writeInt32LE(2, 18);
	head.writeInt32LE(2, 22);
	head.writeUInt16LE(1, 26);
	head.writeUInt16LE(24, 28);

	return Buffer.concat([head, rows]);
};

test("a route's model images are JPEG on Cerebras and PNG elsewhere, unless the spec names the format, and the quality is the spec's or the default", () => {
	expect(frameFormatFor("cerebras")).toEqual({ kind: "jpeg", quality: DEFAULT_JPEG_QUALITY });

	for (const route of ["anthropic", "openai", "typesafeai", "other"]) expect(frameFormatFor(route)).toEqual({ kind: "png" });
	expect(frameFormatFor("cerebras", { format: "png" })).toEqual({ kind: "png" });
	expect(frameFormatFor("anthropic", { format: "jpeg" })).toEqual({ kind: "jpeg", quality: DEFAULT_JPEG_QUALITY });
	expect(frameFormatFor("cerebras", { quality: 60 })).toEqual({ kind: "jpeg", quality: 60 });
	expect(frameFormatFor("anthropic", { quality: 60 })).toEqual({ kind: "png" });
	expect(frameFormatFor("cerebras", { format: "png", quality: 60 })).toEqual({ kind: "png" });
});

test("a frame's model copy is a JPEG under half the PNG's bytes at the default quality, smaller still at a lower one, and the PNG is left as it was", async () => {
	const copy = await modelImage(FRAME, { kind: "jpeg", quality: DEFAULT_JPEG_QUALITY });
	const lower = await modelImage(FRAME, { kind: "jpeg", quality: 50 });

	expect(copy.mimeType).toBe("image/jpeg");
	expect(isJpeg(copy.data)).toBe(true);
	expect(copy.data.length).toBeLessThan(FRAME.data.length / 2);
	expect(lower.data.length).toBeLessThan(copy.data.length);
	expect(FRAME.data).toBe(Buffer.from(FRAME_PNG).toString("base64"));
});

test("a PNG stays a PNG when its JPEG is not smaller, and an image that is not a PNG, or that cannot be read, stays as it is", async () => {
	const flat = stripes();
	const jpeg: Image = { mimeType: "image/jpeg", data: (await modelImage(FRAME, { kind: "jpeg", quality: 80 })).data };
	const broken: Image = { mimeType: "image/png", data: Buffer.from("not an image").toString("base64") };
	const format = { kind: "jpeg", quality: 90 } as const;

	expect(await modelImage(flat, format)).toBe(flat);
	expect(await modelImage(jpeg, format)).toBe(jpeg);
	expect(await modelImage(broken, format)).toBe(broken);
	expect(await modelImage(FRAME, { kind: "png" })).toBe(FRAME);
});

test("read's image processor is none for PNG, and for JPEG converts a PNG when that is smaller, keeps what providers take, converts a BMP and refuses an image it cannot read or one past the limits", async () => {
	const processor = imageProcessorFor({ kind: "jpeg", quality: 80 });
	const flat = stripes();
	const limits = DEFAULT_IMAGE_LIMITS;
	const converted = await processor?.prepare(FRAME_PNG, "image/png", limits);
	const jpeg = Buffer.from(converted?.data ?? "", "base64");

	expect(imageProcessorFor({ kind: "png" })).toBeUndefined();
	expect(converted).toMatchObject({ mimeType: "image/jpeg", convertedFrom: "image/png" });
	expect(converted?.data.length).toBeLessThan(FRAME.data.length / 2);
	expect(await processor?.prepare(Buffer.from(flat.data, "base64"), "image/png", limits)).toEqual({ data: flat.data, mimeType: "image/png" });
	expect(await processor?.prepare(jpeg, "image/jpeg", limits)).toEqual({ data: jpeg.toString("base64"), mimeType: "image/jpeg" });
	expect(await processor?.prepare(bmp(), "image/bmp", limits)).toMatchObject({ mimeType: "image/jpeg", convertedFrom: "image/bmp" });
	expect(await processor?.prepare(Buffer.from("not an image"), "image/png", limits)).toBeUndefined();
	expect(await processor?.prepare(FRAME_PNG, "image/png", { ...limits, maxWidth: 100 })).toBeUndefined();
});

/** An AI call of one image file on an alias of `route`, and the image block the model was sent. */
const sentOn = async (route: string, setting: FrameSetting | undefined, frames?: boolean) => {
	const run = tempRun("frame-format-");
	const faux = fauxProvider({ provider: "faux-frames", models: [{ id: "faux", input: ["text", "image"] }] });
	const models = createModels();
	let context: Context | undefined;

	models.setProvider(faux.provider);
	faux.setResponses([
		(seen) => {
			context = seen;

			return fauxAssistantMessage(fauxText("a tree"));
		},
	]);
	const target = models.getModel("faux-frames", "faux");

	if (target === undefined) throw new Error("no faux model");
	const aliases = { look: { route, model: "faux", paid: false, kind: "llm", target } } satisfies Record<string, ModelAlias>;
	const images = createImages(async () => ({ ok: true, image: FRAME }));
	const ai = createAi({ aliases, models, images, records: run.layout.records, fetchAs: () => fetch, frameFormat: setting, frames });
	const request: AiRequest = { id: "1", kind: "ai.generate", model: "look", prompt: "what is on screen", images: [{ path: "frame.png" }] };

	try {
		const { result } = await ai.call(request, "execution-1");
		const user = context?.messages.find((message) => message.role === "user");
		const blocks = Array.isArray(user?.content) ? user.content.filter((block) => block.type === "image") : [];

		return { result, images: blocks, called: context !== undefined };
	} finally {
		run.remove();
	}
};

test("an SDK AI call sends a JPEG to a model on Cerebras, a PNG to one on Anthropic, and what the spec names to both", async () => {
	const cerebras = await sentOn("cerebras", undefined);
	const anthropic = await sentOn("anthropic", undefined);
	const forcedPng = await sentOn("cerebras", { format: "png" });
	const forcedJpeg = await sentOn("anthropic", { format: "jpeg", quality: 50 });

	expect(cerebras.result.isOk()).toBe(true);
	expect(cerebras.images.map((image) => image.mimeType)).toEqual(["image/jpeg"]);
	expect(anthropic.images).toEqual([{ type: "image", ...FRAME }]);
	expect(forcedPng.images).toEqual([{ type: "image", ...FRAME }]);
	expect(forcedJpeg.images.map((image) => image.mimeType)).toEqual(["image/jpeg"]);
	expect(forcedJpeg.images[0]?.data.length).toBeLessThan(cerebras.images[0]?.data.length ?? 0);
});

test("with frames off, an SDK AI call that names an image is refused whatever the format, and the model is not called", async () => {
	const jpeg = await sentOn("cerebras", { format: "jpeg" }, false);

	expect(jpeg.result.isErr()).toBe(true);
	expect(jpeg.called).toBe(false);
	expect(jpeg.images).toEqual([]);
});
