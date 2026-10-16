/** A section's 4096 blocks as a local palette plus bit-packed indices, as the mod's SectionPacking writes them. */

export const SECTION_BLOCKS = 4096;

export interface PackedSection {
	palette: number[];
	bits: number;
	longs: bigint[];
}

const bitsFor = (paletteSize: number): number => (paletteSize <= 1 ? 0 : Math.max(1, Math.ceil(Math.log2(paletteSize))));

/** Packs global ids given in index order `(y * 16 + z) * 16 + x`. The palette lists ids in order of first appearance. */
export function packSection(ids: ArrayLike<number>): PackedSection {
	const local = new Map<number, number>();
	const palette: number[] = [];

	const indices = Array.from({ length: SECTION_BLOCKS }, (_, i) => {
		const id = ids[i] ?? 0;
		let index = local.get(id);

		if (index === undefined) {
			index = palette.push(id) - 1;
			local.set(id, index);
		}

		return index;
	});

	const bits = bitsFor(palette.length);

	if (bits === 0) return { palette, bits, longs: [] };

	const perLong = Math.floor(64 / bits);
	const longs = Array.from({ length: Math.ceil(SECTION_BLOCKS / perLong) }, () => 0n);

	indices.forEach((index, i) => {
		const at = Math.floor(i / perLong);
		longs[at] = BigInt.asIntN(64, (longs[at] ?? 0n) | (BigInt(index) << BigInt((i % perLong) * bits)));
	});

	return { palette, bits, longs };
}

/** The local palette index of each of the 4096 blocks. Each long holds `64 / bits` indices from the low bits up; none spans two longs. */
export function unpackIndices(bits: number, longs: readonly bigint[]): Uint16Array {
	const out = new Uint16Array(SECTION_BLOCKS);

	if (bits === 0) return out;

	const perLong = Math.floor(64 / bits);
	const mask = 2 ** bits - 1;

	for (let l = 0; l < longs.length; l++) {
		const long = longs[l] ?? 0n;
		const lo = Number(BigInt.asUintN(32, long));
		const hi = Number(BigInt.asUintN(32, long >> 32n));
		const first = l * perLong;
		const count = Math.min(perLong, SECTION_BLOCKS - first);

		for (let k = 0; k < count; k++) {
			const shift = k * bits;
			const value = shift >= 32 ? hi >>> (shift - 32) : shift + bits <= 32 ? lo >>> shift : (lo >>> shift) | (hi << (32 - shift));
			out[first + k] = value & mask;
		}
	}

	return out;
}
