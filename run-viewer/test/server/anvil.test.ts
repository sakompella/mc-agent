import { expect, test } from "bun:test";
import { deflateSync } from "node:zlib";
import { chunkIn, columnOf, stateAt, unpack } from "../../src/server/anvil.ts";
import { readNbt } from "../../src/server/nbt.ts";

/** A small NBT writer for the tests. */
type Written =
	| { readonly byte: number }
	| { readonly int: number }
	| { readonly text: string }
	| { readonly list: ReadonlyArray<Written> }
	| { readonly compound: Readonly<Record<string, Written>> }
	| { readonly longs: ReadonlyArray<bigint> };

const bytesOf = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
	let at = 0;

	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}

	return out;
};

const number = (size: number, write: (view: DataView) => void): Uint8Array => {
	const out = new Uint8Array(size);
	write(new DataView(out.buffer));

	return out;
};

const text = (value: string): Uint8Array => {
	const encoded = new TextEncoder().encode(value);

	return bytesOf([number(2, (view) => view.setUint16(0, encoded.length)), encoded]);
};

const typeOf = (tag: Written): number => ("byte" in tag ? 1 : "int" in tag ? 3 : "text" in tag ? 8 : "list" in tag ? 9 : "compound" in tag ? 10 : 12);

const payload = (tag: Written): Uint8Array => {
	if ("byte" in tag) return number(1, (view) => view.setInt8(0, tag.byte));

	if ("int" in tag) return number(4, (view) => view.setInt32(0, tag.int));

	if ("text" in tag) return text(tag.text);

	if ("list" in tag)
		return bytesOf([number(1, (view) => view.setInt8(0, tag.list[0] === undefined ? 0 : typeOf(tag.list[0]))), number(4, (view) => view.setInt32(0, tag.list.length)), ...tag.list.map(payload)]);

	if ("compound" in tag) return bytesOf([...Object.entries(tag.compound).flatMap(([name, field]) => [new Uint8Array([typeOf(field)]), text(name), payload(field)]), new Uint8Array(1)]);

	return bytesOf([number(4, (view) => view.setInt32(0, tag.longs.length)), ...tag.longs.map((long) => number(8, (view) => view.setBigInt64(0, long)))]);
};

const nbt = (root: Readonly<Record<string, Written>>): Uint8Array => bytesOf([new Uint8Array([10]), text(""), payload({ compound: root })]);

const block = (name: string): Written => ({ compound: { Name: { text: `minecraft:${name}` } } });

const blockWith = (name: string, properties: Readonly<Record<string, string>>): Written => ({
	compound: { Name: { text: `minecraft:${name}` }, Properties: { compound: Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, { text: value }])) } },
});

/** The game's packing: `bits` an index, as many as fit in a long, low bits first. */
const pack = (indices: ReadonlyArray<number>, bits: number): ReadonlyArray<bigint> => {
	const perLong = Math.floor(64 / bits);
	const longs: Array<bigint> = [];

	for (const [index, value] of indices.entries()) {
		const long = Math.floor(index / perLong);
		longs[long] = (longs[long] ?? 0n) | (BigInt(value) << BigInt((index % perLong) * bits));
	}

	return longs.map((long) => BigInt.asIntN(64, long));
};

test("indices unpack as the game packs them, at every width and in the sign bit", () => {
	for (const bits of [4, 5, 6, 7, 8, 12, 15]) {
		const indices = Array.from({ length: 4096 }, (_, index) => (index * 2_654_435_761) % 2 ** bits);
		expect([...unpack(BigInt64Array.from(pack(indices, bits)), bits)]).toEqual(indices);
	}
});

test("a region's chunk reads as its sections' block states, the namespace dropped and the properties sorted", () => {
	const indices = Array.from({ length: 4096 }, (_, index) => (index < 256 ? 1 : index === 256 + 17 ? 2 : 0));

	const chunk = nbt({
		Status: { text: "minecraft:full" },
		sections: {
			list: [
				{ compound: { Y: { byte: 4 }, block_states: { compound: { palette: { list: [block("air")] } } } } },
				{
					compound: {
						Y: { byte: 5 },
						block_states: { compound: { palette: { list: [block("air"), block("stone"), blockWith("oak_stairs", { half: "top", facing: "east" })] }, data: { longs: pack(indices, 4) } } },
					},
				},
			],
		},
	});

	const compressed = deflateSync(chunk);
	const region = new Uint8Array(4096 * 3);
	const view = new DataView(region.buffer);
	view.setUint32(4 * (2 + 3 * 32), (2 << 8) | 1);
	view.setUint32(4096 * 2, compressed.length + 1);
	view.setUint8(4096 * 2 + 4, 2);
	region.set(compressed, 4096 * 2 + 5);
	const read = chunkIn(region, 34, 3);
	const column = read === undefined ? undefined : columnOf(read, 34, 3);

	expect(chunkIn(region, 0, 0)).toBeUndefined();
	expect(column?.sections.size).toBe(2);
	expect(
		column === undefined
			? []
			: [stateAt(column, 544, 80, 48), stateAt(column, 545 + 15, 80, 48 + 15), stateAt(column, 545, 81, 49), stateAt(column, 544, 81, 48), stateAt(column, 544, 70, 48), stateAt(column, 544, 200, 48)],
	).toEqual(["stone", "stone", "oak_stairs[facing=east,half=top]", "air", "air", "air"]);
	expect(readNbt(nbt({ n: { int: -7 } }))).toEqual({ n: -7 });
});
