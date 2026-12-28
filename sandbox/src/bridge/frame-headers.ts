import type { Camera, Coordinates, InBlock } from "../../../mcsdk/src/public.ts";
import type { FrameSize } from "./entities.ts";

/** The `X-Screen-Id` of a frame: a positive integer, or null when the mod sent none (an older mod) or something else. */
const screenIdOf = (header: string | null): number | null => {
	if (header === null) return null;
	const id = Number(header);

	return Number.isSafeInteger(id) && id >= 1 ? id : null;
};

/** The frame's size from its `X-Frame-Width` and `X-Frame-Height`, or null when either is missing or not a positive whole number. */
const frameSizeOf = (headers: Headers): FrameSize | null => {
	const width = Number(headers.get("X-Frame-Width") ?? Number.NaN);
	const height = Number(headers.get("X-Frame-Height") ?? Number.NaN);

	return Number.isSafeInteger(width) && width >= 1 && Number.isSafeInteger(height) && height >= 1 ? { width, height } : null;
};

/** The frame's camera from its `X-Camera-Pitch` and `X-Camera-Yaw`, or null when either is missing or out of its range. */
const cameraOf = (headers: Headers): Camera | null => {
	const pitch = Number(headers.get("X-Camera-Pitch") ?? Number.NaN);
	const yaw = Number(headers.get("X-Camera-Yaw") ?? Number.NaN);

	return pitch >= -90 && pitch <= 90 && yaw >= -180 && yaw < 180 ? { pitch, yaw } : null;
};

/** Where the player's feet were within their block, from the frame's `X-In-Block` (`x,y,z`), or null when it is missing or a part is not from 0 to under 1. */
const inBlockOf = (headers: Headers): InBlock | null => {
	const [x, y, z, ...rest] = (headers.get("X-In-Block") ?? "").split(",").map(Number);
	const part = (n: number | undefined): n is number => n !== undefined && n >= 0 && n < 1;

	return part(x) && part(y) && part(z) && rest.length === 0 ? { x, y, z } : null;
};

/** The player's feet from the world spawn, from the frame's `X-Position` (`x,y,z`, blocks to a tenth), or null when it is missing or not three finite numbers. */
const coordinatesOf = (headers: Headers): Coordinates | null => {
	const [x, y, z, ...rest] = (headers.get("X-Position") ?? "").split(",").map(Number);

	return x !== undefined && y !== undefined && z !== undefined && rest.length === 0 && [x, y, z].every(Number.isFinite) ? { x, y, z } : null;
};

/** What the headers of a `/frame` answer say of its frame. */
export type FrameHeaders = {
	/** The client start the frame's number counts from; null from an older mod. The port's own `boot` is the last start's until the control session is taken again. */
	boot: string | null;
	seq: number;
	ageMsAtFetch: number;
	capturedAtUtc: string;
	screenId: number | null;
	size: FrameSize | null;
	camera: Camera | null;
	inBlock: InBlock | null;
	coordinates: Coordinates | null;
};

/** The frame's headers, with its `X-Position` only `withCoordinates`; null when it came without `X-Frame-Id` or `X-Age-Ms`. */
export const frameHeadersOf = (headers: Headers, withCoordinates: boolean): FrameHeaders | null => {
	const seq = Number(headers.get("X-Frame-Id"));
	const age = Number(headers.get("X-Age-Ms"));
	const captured = Number(headers.get("X-Captured-At-Ms"));

	if (!Number.isInteger(seq) || !Number.isFinite(age)) return null;

	return {
		boot: headers.get("X-Control-Boot"),
		seq,
		ageMsAtFetch: age,
		capturedAtUtc: new Date(Number.isFinite(captured) ? captured : Date.now() - age).toISOString(),
		screenId: screenIdOf(headers.get("X-Screen-Id")),
		size: frameSizeOf(headers),
		camera: cameraOf(headers),
		inBlock: inBlockOf(headers),
		coordinates: withCoordinates ? coordinatesOf(headers) : null,
	};
};
