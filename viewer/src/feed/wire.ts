/** The viewer feed, wire format v1 (docs/VIEWER_FEED.md): frames of `u32 length`, `u8 type`, body; big-endian; `str` is u16 length plus UTF-8. */

export const FEED_VERSION = 1;

export interface PaletteEntry {
	id: number;
	state: string;
	solid: boolean;
	/** Map colour as 0xRRGGBB. */
	rgb: number;
}

export interface EntityTypeName {
	index: number;
	name: string;
}

export interface EntityRecord {
	id: number;
	type: number;
	x: number;
	y: number;
	z: number;
	yaw: number;
	pitch: number;
}

export type FeedMessage =
	| { kind: "hello"; dimension: string; minY: number; height: number }
	| { kind: "palette"; entries: PaletteEntry[] }
	| { kind: "section"; cx: number; sy: number; cz: number; biome: string; palette: number[]; bits: number; longs: bigint[] }
	| { kind: "clear"; cx: number; sy: number; cz: number }
	| { kind: "unload"; cx: number; cz: number }
	| { kind: "entity-types"; types: EntityTypeName[] }
	| { kind: "entities"; entities: EntityRecord[] }
	| { kind: "pose"; x: number; y: number; z: number; yaw: number; pitch: number }
	| { kind: "snapshot-done"; sections: number };

const TYPES = ["hello", "palette", "section", "clear", "unload", "entity-types", "entities", "pose", "snapshot-done"] as const;

const typeCode = (kind: FeedMessage["kind"]): number => TYPES.indexOf(kind) + 1;

const utf8 = new TextDecoder("utf-8", { fatal: true });

class Reader {
	private at = 0;
	private readonly view: DataView;

	constructor(private readonly bytes: Uint8Array) {
		this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	}

	get done(): boolean {
		return this.at === this.bytes.byteLength;
	}

	private advance(n: number): number {
		const at = this.at;

		if (at + n > this.bytes.byteLength) throw new Error("feed frame ends early");
		this.at += n;

		return at;
	}

	u8 = (): number => this.view.getUint8(this.advance(1));
	u16 = (): number => this.view.getUint16(this.advance(2));
	i32 = (): number => this.view.getInt32(this.advance(4));
	i64 = (): bigint => this.view.getBigInt64(this.advance(8));
	f32 = (): number => this.view.getFloat32(this.advance(4));
	f64 = (): number => this.view.getFloat64(this.advance(8));
	str = (): string => {
		const n = this.u16();
		const at = this.advance(n);

		return utf8.decode(this.bytes.subarray(at, at + n));
	};

	list<T>(item: () => T): T[] {
		const n = this.u16();

		return Array.from({ length: n }, item);
	}
}

function decodeBody(r: Reader): FeedMessage {
	const code = r.u8();
	const kind = TYPES[code - 1];

	switch (kind) {
		case "hello": {
			const version = r.u16();

			if (version !== FEED_VERSION) throw new Error(`feed version ${version}, this viewer reads ${FEED_VERSION}`);

			return { kind: "hello", dimension: r.str(), minY: r.i32(), height: r.i32() };
		}

		case "palette":
			return { kind: "palette", entries: r.list(() => ({ id: r.i32(), state: r.str(), solid: r.u8() !== 0, rgb: r.i32() })) };
		case "section":
			return { kind: "section", cx: r.i32(), sy: r.i32(), cz: r.i32(), biome: r.str(), palette: r.list(r.i32), bits: r.u8(), longs: r.list(r.i64) };
		case "clear":
			return { kind: "clear", cx: r.i32(), sy: r.i32(), cz: r.i32() };
		case "unload":
			return { kind: "unload", cx: r.i32(), cz: r.i32() };
		case "entity-types":
			return { kind: "entity-types", types: r.list(() => ({ index: r.u16(), name: r.str() })) };
		case "entities":
			return { kind: "entities", entities: r.list(() => ({ id: r.i32(), type: r.u16(), x: r.f32(), y: r.f32(), z: r.f32(), yaw: r.f32(), pitch: r.f32() })) };
		case "pose":
			return { kind: "pose", x: r.f64(), y: r.f64(), z: r.f64(), yaw: r.f32(), pitch: r.f32() };
		case "snapshot-done":
			return { kind: "snapshot-done", sections: r.i32() };
		default:
			throw new Error(`unknown feed message type ${code}`);
	}
}

/** One frame body (type byte plus fields). Throws on an unknown type, a short body or bytes left over. */
export function decodeFrame(body: Uint8Array): FeedMessage {
	const r = new Reader(body);
	const message = decodeBody(r);

	if (!r.done) throw new Error(`bytes left over in a ${message.kind} frame`);

	return message;
}

/** Splits a byte stream cut at arbitrary points into frames. */
export class FeedDecoder {
	private pending = new Uint8Array(0);

	push(chunk: Uint8Array): FeedMessage[] {
		const bytes = this.pending.byteLength === 0 ? chunk : concat(this.pending, chunk);
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const messages: FeedMessage[] = [];
		let at = 0;

		while (at + 4 <= bytes.byteLength) {
			const end = at + 4 + view.getUint32(at);

			if (end > bytes.byteLength) break;
			messages.push(decodeFrame(bytes.subarray(at + 4, end)));
			at = end;
		}

		this.pending = bytes.slice(at);

		return messages;
	}
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
	const out = new Uint8Array(a.byteLength + b.byteLength);
	out.set(a);
	out.set(b, a.byteLength);

	return out;
}

class Writer {
	private bytes = new Uint8Array(64);
	private view = new DataView(this.bytes.buffer);
	private at = 4;

	private reserve(n: number): number {
		if (this.at + n > this.bytes.byteLength) {
			const grown = new Uint8Array(Math.max(this.bytes.byteLength * 2, this.at + n));
			grown.set(this.bytes);
			this.bytes = grown;
			this.view = new DataView(grown.buffer);
		}

		const at = this.at;
		this.at += n;

		return at;
	}

	/** `reserve` may replace the buffer, so the view is read after it. */
	private put(n: number, write: (view: DataView, at: number) => void): void {
		const at = this.reserve(n);
		write(this.view, at);
	}

	u8 = (v: number): void => this.put(1, (view, at) => view.setUint8(at, v));
	u16 = (v: number): void => {
		if (!Number.isInteger(v) || v < 0 || v > 0xffff) throw new Error(`u16 out of range: ${v}`);
		this.put(2, (view, at) => view.setUint16(at, v));
	};

	i32 = (v: number): void => this.put(4, (view, at) => view.setInt32(at, v));
	i64 = (v: bigint): void => this.put(8, (view, at) => view.setBigInt64(at, v));
	f32 = (v: number): void => this.put(4, (view, at) => view.setFloat32(at, v));
	f64 = (v: number): void => this.put(8, (view, at) => view.setFloat64(at, v));
	str = (v: string): void => {
		const encoded = new TextEncoder().encode(v);
		this.u16(encoded.byteLength);
		const at = this.reserve(encoded.byteLength);
		this.bytes.set(encoded, at);
	};

	list<T>(items: readonly T[], item: (v: T) => void): void {
		this.u16(items.length);

		for (const v of items) item(v);
	}

	/** The frame: `u32 length` of what was written, then the body. */
	frame(): Uint8Array {
		this.view.setUint32(0, this.at - 4);

		return this.bytes.slice(0, this.at);
	}
}

/** Encodes one message as a frame, as the mod's FeedEncoder does. Used by the fake feed and the tests. */
export function encodeFrame(m: FeedMessage): Uint8Array {
	const w = new Writer();
	w.u8(typeCode(m.kind));

	switch (m.kind) {
		case "hello":
			w.u16(FEED_VERSION);
			w.str(m.dimension);
			w.i32(m.minY);
			w.i32(m.height);
			break;
		case "palette":
			w.list(m.entries, (e) => {
				w.i32(e.id);
				w.str(e.state);
				w.u8(e.solid ? 1 : 0);
				w.i32(e.rgb);
			});
			break;
		case "section":
			w.i32(m.cx);
			w.i32(m.sy);
			w.i32(m.cz);
			w.str(m.biome);
			w.list(m.palette, w.i32);
			w.u8(m.bits);
			w.list(m.longs, w.i64);
			break;
		case "clear":
			w.i32(m.cx);
			w.i32(m.sy);
			w.i32(m.cz);
			break;
		case "unload":
			w.i32(m.cx);
			w.i32(m.cz);
			break;
		case "entity-types":
			w.list(m.types, (t) => {
				w.u16(t.index);
				w.str(t.name);
			});
			break;
		case "entities":
			w.list(m.entities, (e) => {
				w.i32(e.id);
				w.u16(e.type);

				for (const v of [e.x, e.y, e.z, e.yaw, e.pitch]) w.f32(v);
			});
			break;
		case "pose":
			w.f64(m.x);
			w.f64(m.y);
			w.f64(m.z);
			w.f32(m.yaw);
			w.f32(m.pitch);
			break;
		case "snapshot-done":
			w.i32(m.sections);
			break;
	}

	return w.frame();
}
