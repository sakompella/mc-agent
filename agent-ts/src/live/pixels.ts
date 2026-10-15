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
