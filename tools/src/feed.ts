import { Data, Effect, Schema } from "effect";

/** The viewer feed's frames (docs/VIEWER_FEED.md, "Wire format v1"), reduced to what a check needs of each. */
export type Message = Data.TaggedEnum<{
	Hello: {};
	Palette: { readonly entries: number };
	Section: { readonly key: readonly [number, number, number] };
	Clear: { readonly key: readonly [number, number, number] };
	Unload: {};
	EntityTypes: {};
	Entities: { readonly count: number };
	Pose: {};
	SnapshotDone: { readonly sections: number };
}>;

export const Message = Data.taggedEnum<Message>();

export class FeedInvalid extends Schema.TaggedError<FeedInvalid>()("FeedInvalid", { reason: Schema.String }) {
	override get message(): string {
		return this.reason;
	}
}

/** The frame type byte of each message. */
export const KIND: Readonly<Record<Message["_tag"], number>> = { Hello: 1, Palette: 2, Section: 3, Clear: 4, Unload: 5, EntityTypes: 6, Entities: 7, Pose: 8, SnapshotDone: 9 };

const VERSION = 1;

const SECTION_BLOCKS = 4096;

const ENTITY_BYTES = 26;

/** The whole frames at the start of `buffer` (a u32 length, then that many bytes) and the bytes of the frame still arriving. */
export const splitFrames = (buffer: Buffer) => {
	const frames: Array<Buffer> = [];
	let at = 0;

	while (buffer.length - at >= 4 && buffer.length - at >= 4 + buffer.readUInt32BE(at)) {
		const length = buffer.readUInt32BE(at);

		frames.push(buffer.subarray(at + 4, at + 4 + length));
		at += 4 + length;
	}

	return { frames, rest: buffer.subarray(at) };
};

class Cursor {
	at = 0;

	constructor(readonly data: Buffer) {}

	u8(): number {
		this.at += 1;

		return this.data.readUInt8(this.at - 1);
	}

	u16(): number {
		this.at += 2;

		return this.data.readUInt16BE(this.at - 2);
	}

	i32(): number {
		this.at += 4;

		return this.data.readInt32BE(this.at - 4);
	}

	skip(bytes: number): void {
		this.at += bytes;
	}

	string(): void {
		this.skip(this.u16());
	}

	key(): readonly [number, number, number] {
		return [this.i32(), this.i32(), this.i32()];
	}
}

const parse = (data: Buffer): Message => {
	const cursor = new Cursor(data);
	const kind = cursor.u8();

	const message = ((): Message => {
		switch (kind) {
			case KIND.Hello:
				if (cursor.u16() !== VERSION) throw new Error("feed version");

				cursor.string();
				cursor.skip(8);

				return Message.Hello();
			case KIND.Palette: {
				const entries = cursor.u16();

				for (let entry = 0; entry < entries; entry += 1) {
					cursor.skip(4);
					cursor.string();
					cursor.skip(5);
				}

				return Message.Palette({ entries });
			}

			case KIND.Section: {
				const key = cursor.key();

				cursor.string();

				const palette = cursor.u16();

				cursor.skip(4 * palette);

				const bits = cursor.u8();
				const longs = cursor.u16();

				cursor.skip(8 * longs);

				if (longs !== (bits === 0 ? 0 : Math.ceil(SECTION_BLOCKS / Math.floor(64 / bits))) || palette < 1 || (bits === 0) !== (palette === 1)) throw new Error("bad section packing");

				return Message.Section({ key });
			}

			case KIND.Clear:
				return Message.Clear({ key: cursor.key() });
			case KIND.Unload:
				cursor.skip(8);

				return Message.Unload();
			case KIND.EntityTypes: {
				const types = cursor.u16();

				for (let type = 0; type < types; type += 1) {
					cursor.skip(2);
					cursor.string();
				}

				return Message.EntityTypes();
			}

			case KIND.Entities: {
				const count = cursor.u16();

				cursor.skip(ENTITY_BYTES * count);

				return Message.Entities({ count });
			}

			case KIND.Pose:
				cursor.skip(32);

				return Message.Pose();
			case KIND.SnapshotDone:
				return Message.SnapshotDone({ sections: cursor.i32() });
			default:
				throw new Error(`unknown type ${kind}`);
		}
	})();

	if (cursor.at !== data.length) throw new Error(`${data.length - cursor.at} bytes left in a type ${kind} frame`);

	return message;
};

/** One frame's message; a frame that does not read as its type says so, including bytes left over. */
export const decodeFrame = (data: Buffer): Effect.Effect<Message, FeedInvalid> => Effect.try({ try: () => parse(data), catch: (error) => new FeedInvalid({ reason: String(error) }) });

/** What a viewer has seen of the feed. */
export interface FeedState {
	readonly counts: ReadonlyMap<number, number>;
	readonly bytes: number;
	readonly snapshotSections?: number;
	/** When the snapshot's last message arrived, ms. */
	readonly snapshotAtMs?: number;
	readonly entities: number;
	readonly sawPose: boolean;
	/** For each section, the messages that changed it and when they arrived, ms. */
	readonly sections: ReadonlyMap<string, ReadonlyArray<readonly [kind: "section" | "clear", atMs: number]>>;
}

export const EMPTY: FeedState = { counts: new Map(), bytes: 0, entities: 0, sawPose: false, sections: new Map() };

const changed = (state: FeedState, key: readonly [number, number, number], kind: "section" | "clear", atMs: number) =>
	new Map(state.sections).set(key.join(","), [...(state.sections.get(key.join(",")) ?? []), [kind, atMs] as const]);

/** The state after one more frame of `size` bytes (its length prefix included) arrived at `atMs`. */
export const take = (state: FeedState, message: Message, size: number, atMs: number): FeedState => {
	const seen = { ...state, bytes: state.bytes + size, counts: new Map(state.counts).set(KIND[message._tag], (state.counts.get(KIND[message._tag]) ?? 0) + 1) };

	return Message.$match(message, {
		Hello: () => seen,
		Palette: () => seen,
		Section: ({ key }) => ({ ...seen, sections: changed(state, key, "section", atMs) }),
		Clear: ({ key }) => ({ ...seen, sections: changed(state, key, "clear", atMs) }),
		Unload: () => seen,
		EntityTypes: () => seen,
		Entities: ({ count }) => ({ ...seen, entities: count }),
		Pose: () => ({ ...seen, sawPose: true }),
		SnapshotDone: ({ sections }) => ({ ...seen, snapshotSections: sections, snapshotAtMs: state.snapshotAtMs ?? atMs }),
	});
};
