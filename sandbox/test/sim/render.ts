import { Result } from "better-result";
import type { ScreenKind } from "../../src/bridge/screen.ts";

/**
 * What a simulated frame shows. It stands in for pixels: the frame bytes carry it, and the analyzer reads it back from the bytes.
 * Nothing else of the world is in a frame, so the agent sees only what a picture could show.
 */
export type Rendered = {
	screen: ScreenKind;
	flash: boolean;
	scene: number;
	target: "tree" | "owner" | "none";
	near: boolean;
	crack: number;
	wood: number;
	hearts: number;
	/** How big the target looks. It grows as the agent walks up to it. */
	view: number;
};

const MAGIC = [0x89, 0x50, 0x4e, 0x47];

const FRAME_BYTES = 1200;

/** PNG magic, the visible features as text, then filler that depends on the frame number, so each frame has its own hash like a rendered one. */
export function encodeFrame(rendered: Rendered, seq: number): Uint8Array {
	const body = new TextEncoder().encode(JSON.stringify(rendered));
	const bytes = new Uint8Array(Math.max(FRAME_BYTES, MAGIC.length + 2 + body.length));
	bytes.set(MAGIC, 0);
	bytes[4] = body.length >> 8;
	bytes[5] = body.length & 0xff;
	bytes.set(body, 6);

	for (let i = 6 + body.length; i < bytes.length; i++) bytes[i] = (seq * 31 + i * 17) & 0xff;

	return bytes;
}

/** The features of a frame, or null when the bytes are not a simulated frame. */
export function decodeFrame(png: Uint8Array): Rendered | null {
	if (!MAGIC.every((b, i) => png[i] === b)) return null;
	const length = (png[4] ?? 0) * 256 + (png[5] ?? 0);

	// SAFETY: the bytes were written by encodeFrame in this module, which writes a Rendered.
	return Result.try(() => JSON.parse(new TextDecoder().decode(png.subarray(6, 6 + length))) as Rendered).unwrapOr(null);
}
