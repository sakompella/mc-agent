import { KIND, Message } from "../feed.ts";

const u8 = (value: number): Buffer => Buffer.from([value]);

const u16 = (value: number): Buffer => {
	const out = Buffer.alloc(2);

	out.writeUInt16BE(value);

	return out;
};

const i32 = (value: number): Buffer => {
	const out = Buffer.alloc(4);

	out.writeInt32BE(value);

	return out;
};

const text = (value: string): Buffer => Buffer.concat([u16(Buffer.byteLength(value)), Buffer.from(value)]);

const key = (value: readonly [number, number, number]): Buffer => Buffer.concat(value.map(i32));

const body = (message: Message): Buffer =>
	Message.$match(message, {
		Hello: () => Buffer.concat([u16(1), text("minecraft:overworld"), i32(-64), i32(384)]),
		Palette: ({ entries }) => Buffer.concat([u16(entries), ...Array.from({ length: entries }, () => Buffer.concat([i32(1), text("minecraft:stone"), u8(1), i32(0x808080)]))]),
		Section: ({ key: at }) => Buffer.concat([key(at), text("minecraft:plains"), u16(1), i32(1), u8(0), u16(0)]),
		Clear: ({ key: at }) => key(at),
		Unload: () => Buffer.concat([i32(0), i32(0)]),
		EntityTypes: () => Buffer.concat([u16(1), u16(0), text("minecraft:cow")]),
		Entities: ({ count }) => Buffer.concat([u16(count), Buffer.alloc(26 * count)]),
		Pose: () => Buffer.alloc(32),
		SnapshotDone: ({ sections }) => i32(sections),
	});

/** The frame (length prefix included) a feed sends for `message`. */
export const encodeFrame = (message: Message): Buffer => {
	const payload = Buffer.concat([u8(KIND[message._tag]), body(message)]);

	const length = Buffer.alloc(4);

	length.writeUInt32BE(payload.length);

	return Buffer.concat([length, payload]);
};
