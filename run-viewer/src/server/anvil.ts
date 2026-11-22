import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, inflateSync } from "node:zlib";
import { Predicate } from "effect";
import { type Compound, readNbt, type Tag } from "./nbt.ts";

/**
 * A small reader of the game's Anvil worlds (1.18 and later): region files `region/r.<rx>.<rz>.mca`, each 32 by 32 chunks, a chunk an NBT compound
 * whose `sections` hold 16-block cubes as a palette of block states and indices packed into longs, none spanning two longs.
 */

/** A block state as `name[key=value,...]` with the keys sorted, without the `minecraft:` namespace: `oak_log[axis=y]`, `stone`. */
export type BlockState = string;

export const AIR: BlockState = "air";

/** One 16-block cube of a chunk: its palette, and the palette index of each block at `(y * 16 + z) * 16 + x`, or none when the palette has one state. */
export interface Section {
	readonly palette: ReadonlyArray<BlockState>;
	readonly indices: Uint16Array | null;
}

/** A chunk's blocks: its sections by their y (block y over 16, floored). */
export interface Column {
	readonly cx: number;
	readonly cz: number;
	readonly sections: ReadonlyMap<number, Section>;
}

const isCompound = (tag: Tag | undefined): tag is Compound => Predicate.isObject(tag) && !Array.isArray(tag) && !ArrayBuffer.isView(tag);

const NAMESPACE = "minecraft:";

const stateOf = (entry: Tag): BlockState => {
	if (!isCompound(entry)) return AIR;
	const name = String(entry["Name"] ?? AIR).replace(NAMESPACE, "");
	const properties = entry["Properties"];

	if (!isCompound(properties)) return name;

	const pairs = Object.keys(properties)
		.toSorted()
		.map((key) => `${key}=${String(properties[key])}`);

	return `${name}[${pairs.join(",")}]`;
};

/** Unpacks 4096 indices of `bits` each (at most 16), as many as fit in a long, low bits first. The longs are in the host's order, little-endian. */
export const unpack = (longs: BigInt64Array, bits: number): Uint16Array => {
	const words = new Uint32Array(longs.buffer, longs.byteOffset, longs.length * 2);
	const indices = new Uint16Array(4096);
	const perLong = Math.floor(64 / bits);
	const mask = (1 << bits) - 1;

	for (let index = 0; index < 4096; index += 1) {
		const long = Math.floor(index / perLong);
		const shift = (index % perLong) * bits;
		const low = words[long * 2] ?? 0;
		const high = words[long * 2 + 1] ?? 0;
		const value = shift >= 32 ? high >>> (shift - 32) : shift + bits <= 32 ? low >>> shift : (low >>> shift) | (high << (32 - shift));
		indices[index] = value & mask;
	}

	return indices;
};

const sectionOf = (tag: Compound): Section | undefined => {
	const states = tag["block_states"];

	if (!isCompound(states)) return undefined;
	const palette = Array.isArray(states["palette"]) ? states["palette"].map(stateOf) : [];
	const data = states["data"];

	if (palette.length <= 1 || !(data instanceof BigInt64Array)) return { palette: palette.length === 0 ? [AIR] : palette, indices: null };

	return { palette, indices: unpack(data, Math.max(4, Math.ceil(Math.log2(palette.length)))) };
};

/** A chunk's compound as a column; none for a chunk the game has not finished generating. */
export const columnOf = (chunk: Compound, cx: number, cz: number): Column | undefined => {
	const status = String(chunk["Status"] ?? "").replace(NAMESPACE, "");

	if (status !== "full") return undefined;
	const sections = new Map<number, Section>();

	for (const tag of Array.isArray(chunk["sections"]) ? chunk["sections"] : []) {
		if (!isCompound(tag)) continue;
		const section = sectionOf(tag);

		if (section !== undefined) sections.set(Number(tag["Y"]), section);
	}

	return { cx, cz, sections };
};

export const stateAt = (column: Column, x: number, y: number, z: number): BlockState => {
	const section = column.sections.get(Math.floor(y / 16));

	if (section === undefined) return AIR;

	return section.indices === null ? (section.palette[0] ?? AIR) : (section.palette[section.indices[((y & 15) * 16 + (z & 15)) * 16 + (x & 15)] ?? 0] ?? AIR);
};

const SECTOR = 4096;

const decompress = (kind: number, bytes: Uint8Array): Uint8Array => {
	switch (kind) {
		case 1:
			return gunzipSync(bytes);
		case 2:
			return inflateSync(bytes);
		case 3:
			return bytes;
		default:
			throw new Error(`region: chunk compression ${kind} is not read`);
	}
};

/** The compound of chunk `(cx, cz)` in a region file's bytes; none where the region has no such chunk. */
export const chunkIn = (region: Uint8Array, cx: number, cz: number): Compound | undefined => {
	const view = new DataView(region.buffer, region.byteOffset, region.byteLength);
	const entry = 4 * ((cx & 31) + (cz & 31) * 32);

	if (region.byteLength < SECTOR * 2) return undefined;
	const sector = view.getUint32(entry) >>> 8;

	if (sector === 0) return undefined;
	const start = sector * SECTOR;
	const length = view.getUint32(start);

	return readNbt(decompress(view.getUint8(start + 4), region.subarray(start + 5, start + 4 + length)));
};

/** Reads chunks from one world's `region/` folder, keeping the region files it read; a missing or unfinished chunk is none. */
export const regionReader = (worldDir: string) => {
	const regions = new Map<string, Uint8Array | undefined>();

	const regionAt = (rx: number, rz: number): Uint8Array | undefined => {
		const path = join(worldDir, "region", `r.${rx}.${rz}.mca`);

		if (!regions.has(path)) regions.set(path, statSync(path, { throwIfNoEntry: false })?.isFile() === true ? readFileSync(path) : undefined);

		return regions.get(path);
	};

	return (cx: number, cz: number): Column | undefined => {
		const region = regionAt(cx >> 5, cz >> 5);

		try {
			const chunk = region === undefined ? undefined : chunkIn(region, cx, cz);

			return chunk === undefined ? undefined : columnOf(chunk, cx, cz);
		} catch {
			return undefined; // a live server may be writing the chunk as it is read: it is missing
		}
	};
};

/** The world's seed from its `level.dat`, as text; none when the file has none. */
export const seedOf = (worldDir: string): string | undefined => {
	const path = join(worldDir, "level.dat");

	if (statSync(path, { throwIfNoEntry: false })?.isFile() !== true) return undefined;
	const data = readNbt(gunzipSync(readFileSync(path)))["Data"];
	const settings = isCompound(data) ? data["WorldGenSettings"] : undefined;
	const seed = isCompound(settings) ? settings["seed"] : isCompound(data) ? data["RandomSeed"] : undefined;

	return Predicate.isBigInt(seed) ? String(seed) : undefined;
};
