import { inflateRawSync } from "node:zlib";

const END_OF_DIRECTORY = 0x06054b50;

const CENTRAL_ENTRY = 0x02014b50;

const LOCAL_ENTRY = 0x04034b50;

const STORED = 0;

const DEFLATED = 8;

/** The files of a zip archive (a jar), by name, each read on request. Directory entries are left out. */
export class Zip {
	private constructor(
		private readonly bytes: Buffer,
		private readonly entries: ReadonlyMap<string, { readonly method: number; readonly size: number; readonly offset: number }>,
	) {}

	static read(data: Uint8Array): Zip {
		const bytes = Buffer.from(data);
		const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));

		if (end < 0 || bytes.readUInt32LE(end) !== END_OF_DIRECTORY) throw new Error("not a zip archive");

		const entries = new Map<string, { readonly method: number; readonly size: number; readonly offset: number }>();
		let at = bytes.readUInt32LE(end + 16);

		for (let remaining = bytes.readUInt16LE(end + 10); remaining > 0; remaining -= 1) {
			if (bytes.readUInt32LE(at) !== CENTRAL_ENTRY) throw new Error("damaged zip directory");

			const nameLength = bytes.readUInt16LE(at + 28);
			const extraLength = bytes.readUInt16LE(at + 30);
			const commentLength = bytes.readUInt16LE(at + 32);
			const name = bytes.toString("utf8", at + 46, at + 46 + nameLength);

			if (!name.endsWith("/")) entries.set(name, { method: bytes.readUInt16LE(at + 10), size: bytes.readUInt32LE(at + 20), offset: bytes.readUInt32LE(at + 42) });

			at += 46 + nameLength + extraLength + commentLength;
		}

		return new Zip(bytes, entries);
	}

	get names(): ReadonlyArray<string> {
		return [...this.entries.keys()];
	}

	has(name: string): boolean {
		return this.entries.has(name);
	}

	file(name: string): Buffer {
		const entry = this.entries.get(name);

		if (entry === undefined) throw new Error(`no ${name} in the archive`);

		if (this.bytes.readUInt32LE(entry.offset) !== LOCAL_ENTRY) throw new Error("damaged zip entry");

		const start = entry.offset + 30 + this.bytes.readUInt16LE(entry.offset + 26) + this.bytes.readUInt16LE(entry.offset + 28);
		const stored = this.bytes.subarray(start, start + entry.size);

		if (entry.method === STORED) return stored;

		if (entry.method === DEFLATED) return inflateRawSync(stored);

		throw new Error(`zip method ${entry.method} is not supported`);
	}
}
