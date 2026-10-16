import { describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { packSection, SECTION_BLOCKS, unpackIndices } from "../src/feed/packing.ts";
import { encodeFrame, FeedDecoder, type FeedMessage } from "../src/feed/wire.ts";

const i32 = gs.integers({ minValue: -(2 ** 31), maxValue: 2 ** 31 - 1 });
const u16 = gs.integers({ minValue: 0, maxValue: 0xffff });
const f32 = gs.floats({ allowNan: false }).map(Math.fround);
const f64 = gs.floats({ allowNan: false });
const str = gs.text({ codec: "utf-8", maxSize: 40 });
const list = <T>(g: gs.Generator<T>) => gs.arrays(g, { maxSize: 6 });

const message: gs.Generator<FeedMessage> = gs.oneOf(
	gs.record({ kind: gs.just("hello" as const), dimension: str, minY: i32, height: i32 }),
	gs.record({ kind: gs.just("palette" as const), entries: list(gs.record({ id: i32, state: str, solid: gs.booleans(), rgb: i32 })) }),
	gs.record({
		kind: gs.just("section" as const),
		cx: i32,
		sy: i32,
		cz: i32,
		biome: str,
		palette: list(i32),
		bits: gs.integers({ minValue: 0, maxValue: 255 }),
		longs: list(gs.bigIntegers({ minValue: -(2n ** 63n), maxValue: 2n ** 63n - 1n })),
	}),
	gs.record({ kind: gs.just("clear" as const), cx: i32, sy: i32, cz: i32 }),
	gs.record({ kind: gs.just("unload" as const), cx: i32, cz: i32 }),
	gs.record({ kind: gs.just("entity-types" as const), types: list(gs.record({ index: u16, name: str })) }),
	gs.record({ kind: gs.just("entities" as const), entities: list(gs.record({ id: i32, type: u16, x: f32, y: f32, z: f32, yaw: f32, pitch: f32 })) }),
	gs.record({ kind: gs.just("pose" as const), x: f64, y: f64, z: f64, yaw: f32, pitch: f32 }),
	gs.record({ kind: gs.just("snapshot-done" as const), sections: i32 }),
);

describe("feed frames", () => {
	test("any messages, encoded and cut into chunks at any points, decode to the same messages in order", () => {
		hegel.test((tc) => {
			const messages = tc.draw(gs.arrays(message, { maxSize: 8 }));
			const frames = messages.map(encodeFrame);
			const stream = new Uint8Array(frames.reduce((n, f) => n + f.byteLength, 0));
			let at = 0;

			for (const f of frames) {
				stream.set(f, at);
				at += f.byteLength;
			}

			const cuts = tc.draw(gs.arrays(gs.integers({ minValue: 0, maxValue: stream.byteLength }), { maxSize: 6 })).toSorted((a, b) => a - b);
			const decoder = new FeedDecoder();
			const decoded = [0, ...cuts].flatMap((from, i) => decoder.push(stream.subarray(from, cuts[i] ?? stream.byteLength)));

			expect(decoded).toEqual(messages);
		});
	});
});

/** Reads index `i` straight off the 64-bit longs with BigInt arithmetic. */
function referenceIndex(bits: number, longs: readonly bigint[], i: number): number {
	const perLong = Math.floor(64 / bits);
	const long = BigInt.asUintN(64, longs[Math.floor(i / perLong)] ?? 0n);

	return Number((long >> BigInt((i % perLong) * bits)) & ((1n << BigInt(bits)) - 1n));
}

describe("section packing", () => {
	test("unpacking agrees with a BigInt reference for any bit width and any longs", () => {
		hegel.test((tc) => {
			const bits = tc.draw(gs.integers({ minValue: 1, maxValue: 16 }));
			const perLong = Math.floor(64 / bits);
			const longs = tc.draw(
				gs.arrays(gs.bigIntegers({ minValue: -(2n ** 63n), maxValue: 2n ** 63n - 1n }), {
					minSize: Math.ceil(SECTION_BLOCKS / perLong),
					maxSize: Math.ceil(SECTION_BLOCKS / perLong),
				}),
			);
			const unpacked = unpackIndices(bits, longs);

			for (let i = 0; i < SECTION_BLOCKS; i++) expect(unpacked[i]).toBe(referenceIndex(bits, longs, i));
		});
	});

	test("packing then unpacking gives back the block ids", () => {
		hegel.test((tc) => {
			const ids = tc.draw(gs.arrays(gs.integers({ minValue: 0, maxValue: 40_000 }), { minSize: 1, maxSize: 300 }));
			const run = tc.draw(gs.integers({ minValue: 1, maxValue: 64 }));
			const blocks = Array.from({ length: SECTION_BLOCKS }, (_, i) => ids[Math.floor(i / run) % ids.length] ?? 0);
			const packed = packSection(blocks);
			const indices = unpackIndices(packed.bits, packed.longs);

			expect(Array.from(indices, (index) => packed.palette[index])).toEqual(blocks);
		});
	});
});
