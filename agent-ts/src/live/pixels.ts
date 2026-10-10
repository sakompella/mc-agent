import { inflateSync } from "node:zlib";
import type { FrameAnalyzer, FrameFeatures } from "../observation.ts";

/** A picture shrunk to a grid of mean brightness, 0..255, row by row. */
export type LumaGrid = { cols: number; rows: number; cells: Float64Array };

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const paeth = (a: number, b: number, c: number): number => {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);

	return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

/** The pixels of a PNG with the row filters undone: `channels` bytes per pixel, row by row. */
export type DecodedPng = { width: number; height: number; channels: 3 | 4; pixels: Uint8Array };

/**
 * An 8-bit RGB or RGBA PNG without interlacing, which is what the bridge serves, decoded with zlib. Null for anything else. A 640x360
 * frame takes about a millisecond.
 */
export function decodePng(png: Uint8Array): DecodedPng | null {
	if (png.length < 33 || !SIGNATURE.every((b, i) => png[i] === b)) return null;
	const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
	let width = 0;
	let height = 0;
	let channels: 3 | 4 | 0 = 0;
	const data: Uint8Array[] = [];

	for (let at = 8; at + 8 <= png.length; ) {
		const length = view.getUint32(at);
		const type = String.fromCharCode(png[at + 4]!, png[at + 5]!, png[at + 6]!, png[at + 7]!);
		const body = png.subarray(at + 8, at + 8 + length);

		if (type === "IHDR") {
			width = view.getUint32(at + 8);
			height = view.getUint32(at + 12);
			const [depth, color, , , interlace] = [body[8], body[9], body[10], body[11], body[12]];

			if (depth !== 8 || interlace !== 0 || (color !== 2 && color !== 6)) return null;
			channels = color === 2 ? 3 : 4;
		} else if (type === "IDAT") data.push(body);
		else if (type === "IEND") break;
		at += 12 + length;
	}

	if (width === 0 || height === 0 || channels === 0) return null;
	let raw: Uint8Array;

	try {
		raw = inflateSync(Buffer.concat(data));
	} catch {
		return null;
	}

	const stride = width * channels;

	if (raw.length < height * (stride + 1)) return null;
	const pixels = new Uint8Array(height * stride);
	let previous = new Uint8Array(stride);

	for (let y = 0; y < height; y++) {
		const filter = raw[y * (stride + 1)]!;
		const source = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
		const line = pixels.subarray(y * stride, (y + 1) * stride);

		for (let i = 0; i < stride; i++) {
			const left = i >= channels ? line[i - channels]! : 0;
			const up = previous[i]!;
			const upLeft = i >= channels ? previous[i - channels]! : 0;
			const x = source[i]!;
			line[i] = (filter === 1 ? x + left : filter === 2 ? x + up : filter === 3 ? x + ((left + up) >> 1) : filter === 4 ? x + paeth(left, up, upLeft) : x) & 0xff;
		}

		previous = line;
	}

	return { width, height, channels, pixels };
}

/** The picture shrunk to a grid of mean brightness. Null when the PNG is not one the bridge serves. */
export function lumaGrid(png: Uint8Array, cols: number, rows: number): LumaGrid | null {
	const decoded = decodePng(png);

	if (decoded === null) return null;
	const { width, height, channels, pixels } = decoded;
	const sums = new Float64Array(cols * rows);
	const counts = new Float64Array(cols * rows);

	for (let y = 0; y < height; y++) {
		const row = Math.min(rows - 1, Math.floor((y * rows) / height));

		for (let x = 0; x < width; x++) {
			const p = (y * width + x) * channels;
			const cell = row * cols + Math.min(cols - 1, Math.floor((x * cols) / width));
			sums[cell]! += 0.299 * pixels[p]! + 0.587 * pixels[p + 1]! + 0.114 * pixels[p + 2]!;
			counts[cell]! += 1;
		}
	}

	return { cols, rows, cells: sums.map((sum, i) => sum / Math.max(1, counts[i]!)) };
}

/**
 * The ground the next step or two lands on, in a first-person frame at the normal field of view: the middle of the picture, above the
 * hotbar and left of the hand. Calibrated on saved frames (`agent-ts/calibration/README.md`).
 */
export const GROUND_AHEAD = { x: 0.3, y: 0.6, w: 0.4, h: 0.26 } as const;

/** Lava's own colours: bright red and orange with little blue. The gold block's dark edges stay below the red-minus-green margin. */
const isLavaColour = (r: number, g: number, b: number): boolean => r > 180 && b < 80 && r - g > 100;

/** The share of the region's pixels (those whose centres are in it) that have lava's colours, 0..1. Null when the PNG is not one the bridge serves. */
export function lavaShare(png: Uint8Array, region: { x: number; y: number; w: number; h: number } = GROUND_AHEAD): number | null {
	const decoded = decodePng(png);

	if (decoded === null) return null;
	const { width, height, channels, pixels } = decoded;
	const first = (at: number, size: number): number => Math.max(0, Math.ceil(at * size - 0.5));
	const [x0, x1] = [first(region.x, width), first(region.x + region.w, width)];
	const [y0, y1] = [first(region.y, height), first(region.y + region.h, height)];
	let lava = 0;

	for (let y = y0; y < y1; y++) {
		for (let x = x0; x < x1; x++) {
			const p = (y * width + x) * channels;

			if (isLavaColour(pixels[p]!, pixels[p + 1]!, pixels[p + 2]!)) lava += 1;
		}
	}

	return lava / Math.max(1, (x1 - x0) * (y1 - y0));
}

/** More than this share of lava colour on the ground ahead stops a forward step. On 208 labelled saved frames, lava within about two blocks straight ahead gave 0.12 or more (one borderline frame 0.05), and lava farther off or to the side 0.08 or less. */
export const LAVA_AHEAD_SHARE = 0.1;

/** Lava on the ground the next forward step lands on, from the pixels alone. */
export const lavaAhead = (png: Uint8Array): boolean => (lavaShare(png) ?? 0) > LAVA_AHEAD_SHARE;

/** The mean absolute difference of two grids of one size, 0..255. */
export const gridDistance = (a: LumaGrid, b: LumaGrid): number => a.cells.reduce((sum, value, i) => sum + Math.abs(value - b.cells[i]!), 0) / a.cells.length;

export type PixelThresholds = {
	/** A grid this far from the last changed picture counts as a change: walking, turning, something moving. */
	change: number;
	/** A grid this far from the previous frame is a jump of the whole view: a death, a teleport, a screen. */
	jump: number;
};

export const DEFAULT_PIXEL_THRESHOLDS: PixelThresholds = { change: 2, jump: 60 };

/**
 * The live frame analyzer: a 16x9 brightness grid per frame. `signature` counts visible changes and `scene` counts view jumps, so equal
 * values mean "no change". It tracks nothing, so `tracking` is always false and no anchor is ever reported lost.
 */
export function pixelAnalyzer(thresholds: PixelThresholds = DEFAULT_PIXEL_THRESHOLDS): FrameAnalyzer {
	let reference: LumaGrid | null = null;
	let last: LumaGrid | null = null;
	let changes = 0;
	let jumps = 0;

	return {
		features: (png): FrameFeatures | null => {
			const grid = lumaGrid(png, 16, 9);

			if (grid === null) return null;

			if (last !== null && gridDistance(grid, last) >= thresholds.jump) jumps += 1;

			if (reference === null || gridDistance(grid, reference) >= thresholds.change) {
				changes += 1;
				reference = grid;
			}

			last = grid;

			return { scene: jumps, signature: changes, tracking: false };
		},
	};
}
