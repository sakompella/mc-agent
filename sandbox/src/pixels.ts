import { PNG } from "pngjs";
import { Result } from "better-result";
import type { WireObservation } from "../../mcsdk/src/client.ts";

/** The pixels of a PNG in base64 as `observe` sends them, or null when it is not a PNG. */
export const pixelsOf = (png: string): NonNullable<WireObservation["pixels"]> | null =>
	Result.try(() => PNG.sync.read(Buffer.from(png, "base64"))).match({ ok: ({ width, height, data }) => ({ width, height, rgba: data.toString("base64") }), err: () => null });
