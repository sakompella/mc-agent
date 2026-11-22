import { crc32, deflateRawSync } from "node:zlib";

/** A zip archive of `files` (name to bytes), each stored when its own `deflate` (else `deflate`) is false and deflated otherwise; what a jar is made of. */
export const zipOf = (files: ReadonlyArray<readonly [name: string, data: Uint8Array, deflate?: boolean]>, deflateAll = true): Buffer => {
	const parts: Array<Buffer> = [];
	const directory: Array<Buffer> = [];
	let offset = 0;

	for (const [name, data, own] of files) {
		const deflate = own ?? deflateAll;
		const raw = Buffer.from(data);
		const body = deflate ? deflateRawSync(raw) : raw;
		const label = Buffer.from(name);
		const header = Buffer.alloc(30);

		header.writeUInt32LE(0x04034b50, 0);
		header.writeUInt16LE(20, 4);
		header.writeUInt16LE(deflate ? 8 : 0, 8);
		header.writeUInt32LE(crc32(raw), 14);
		header.writeUInt32LE(body.length, 18);
		header.writeUInt32LE(raw.length, 22);
		header.writeUInt16LE(label.length, 26);

		const entry = Buffer.alloc(46);

		entry.writeUInt32LE(0x02014b50, 0);
		entry.writeUInt16LE(20, 4);
		entry.writeUInt16LE(20, 6);
		entry.writeUInt16LE(deflate ? 8 : 0, 10);
		entry.writeUInt32LE(crc32(raw), 16);
		entry.writeUInt32LE(body.length, 20);
		entry.writeUInt32LE(raw.length, 24);
		entry.writeUInt16LE(label.length, 28);
		entry.writeUInt32LE(offset, 42);

		parts.push(header, label, body);
		directory.push(entry, label);
		offset += header.length + label.length + body.length;
	}

	const central = Buffer.concat(directory);
	const end = Buffer.alloc(22);

	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(files.length, 8);
	end.writeUInt16LE(files.length, 10);
	end.writeUInt32LE(central.length, 12);
	end.writeUInt32LE(offset, 16);

	return Buffer.concat([...parts, central, end]);
};
