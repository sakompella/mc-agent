import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { rename } from "node:fs/promises";
import { crc32, createDeflateRaw } from "node:zlib";
import { Zip } from "./zip.ts";

export const RECORDING = "recording.tmcpr";

export const METADATA = "metaData.json";

/** ReplayMod checks its cache of a replay against this entry: the recording's CRC-32 as a decimal number. */
export const RECORDING_CRC = "recording.tmcpr.crc32";

/** The `metaData.json` of a ReplayMod replay (ReplayStudio's `ReplayMetaData`). Format 14 has the login phase in the recording. */
export interface ReplayMetaData {
	readonly singleplayer: boolean;
	readonly serverName: string;
	readonly duration: number;
	readonly date: number;
	readonly mcversion: string;
	readonly fileFormat: "MCPR";
	readonly fileFormatVersion: 14;
	readonly protocol: number;
	readonly generator: string;
	readonly selfId: number;
	readonly players: ReadonlyArray<string>;
}

export interface Replay {
	readonly metadata: ReplayMetaData;
	readonly records: ReadonlyArray<ReplayRecord>;
}

export interface ReplayRecord {
	readonly time: number;
	readonly packet: Buffer;
}

/** One record of `recording.tmcpr`: milliseconds since the recording began and the packet's length, both 32-bit big-endian, then the packet (VarInt id and body). */
export const recordBytes = (time: number, packet: Uint8Array): Buffer => {
	const head = Buffer.alloc(8);
	head.writeInt32BE(time, 0);
	head.writeInt32BE(packet.length, 4);

	return Buffer.concat([head, packet]);
};

export const readRecords = function* (recording: Buffer): Generator<ReplayRecord> {
	let at = 0;

	while (at + 8 <= recording.length) {
		const length = recording.readInt32BE(at + 4);

		if (at + 8 + length > recording.length) break;

		yield { time: recording.readInt32BE(at), packet: recording.subarray(at + 8, at + 8 + length) };
		at += 8 + length;
	}

	if (at !== recording.length) throw new Error(`${RECORDING} ends inside a record at byte ${at}`);
};

const LOCAL_ENTRY = 0x04034b50;

const DATA_DESCRIPTOR = 0x08074b50;

const CENTRAL_ENTRY = 0x02014b50;

const END_OF_DIRECTORY = 0x06054b50;

/** Bit 3: sizes and CRC follow the data; bit 11: the name is UTF-8. */
const STREAMED_FLAGS = 0x0808;

const UTF8_FLAG = 0x0800;

const STORED = 0;

const DEFLATED = 8;

interface Entry {
	readonly name: Buffer;
	readonly flags: number;
	readonly method: number;
	readonly crc: number;
	readonly compressed: number;
	readonly size: number;
	readonly offset: number;
}

/** MS-DOS time and date of `date`, local time, as zip stores them. */
const dosTime = (date: Date): readonly [number, number] => [
	(date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
	((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
];

/**
 * A `.mcpr` written while the recording goes on: `recording.tmcpr` is deflated straight into the zip in `PATH.part`, so memory stays flat.
 * `finish` adds `metaData.json` and the CRC entry, writes the zip directory and renames the file to PATH. Zip64 is not written, so an archive stops at 4 GiB.
 */
export class McprWriter {
	private readonly file;
	private readonly deflate = createDeflateRaw();
	private readonly time: readonly [number, number];
	private readonly entries: Array<Entry> = [];
	private written = 0;
	private crc = 0;
	private size = 0;
	private compressed = 0;

	constructor(
		readonly path: string,
		date: Date,
	) {
		this.file = createWriteStream(`${path}.part`);
		this.time = dosTime(date);
		this.write(this.localHeader(Buffer.from(RECORDING), STREAMED_FLAGS, DEFLATED, 0, 0, 0));
		this.deflate.on("data", (chunk: Buffer) => {
			this.compressed += chunk.length;
			this.write(chunk);
		});
	}

	record(time: number, packet: Uint8Array): void {
		const bytes = recordBytes(time, packet);
		this.crc = crc32(bytes, this.crc);
		this.size += bytes.length;
		this.deflate.write(bytes);
	}

	async finish(metadata: ReplayMetaData): Promise<void> {
		const ended = once(this.deflate, "end");
		this.deflate.end();
		await ended;

		const descriptor = Buffer.alloc(16);
		descriptor.writeUInt32LE(DATA_DESCRIPTOR, 0);
		descriptor.writeUInt32LE(this.crc, 4);
		descriptor.writeUInt32LE(this.compressed, 8);
		descriptor.writeUInt32LE(this.size, 12);
		this.write(descriptor);
		this.entries.push({ name: Buffer.from(RECORDING), flags: STREAMED_FLAGS, method: DEFLATED, crc: this.crc, compressed: this.compressed, size: this.size, offset: 0 });
		this.stored(METADATA, Buffer.from(JSON.stringify(metadata)));
		this.stored(RECORDING_CRC, Buffer.from(String(this.crc)));

		const directoryOffset = this.written;

		for (const entry of this.entries) this.write(this.centralHeader(entry));

		const end = Buffer.alloc(22);
		end.writeUInt32LE(END_OF_DIRECTORY, 0);
		end.writeUInt16LE(this.entries.length, 8);
		end.writeUInt16LE(this.entries.length, 10);
		end.writeUInt32LE(this.written - directoryOffset, 12);
		end.writeUInt32LE(directoryOffset, 16);
		this.write(end);

		const closed = once(this.file, "finish");
		this.file.end();
		await closed;
		await rename(`${this.path}.part`, this.path);
	}

	private stored(name: string, data: Buffer): void {
		const nameBytes = Buffer.from(name);
		const crc = crc32(data);
		const offset = this.written;

		this.write(this.localHeader(nameBytes, UTF8_FLAG, STORED, crc, data.length, data.length));
		this.write(data);
		this.entries.push({ name: nameBytes, flags: UTF8_FLAG, method: STORED, crc, compressed: data.length, size: data.length, offset });
	}

	private localHeader(name: Buffer, flags: number, method: number, crc: number, compressed: number, size: number): Buffer {
		const header = Buffer.alloc(30);
		header.writeUInt32LE(LOCAL_ENTRY, 0);
		header.writeUInt16LE(20, 4);
		header.writeUInt16LE(flags, 6);
		header.writeUInt16LE(method, 8);
		header.writeUInt16LE(this.time[0], 10);
		header.writeUInt16LE(this.time[1], 12);
		header.writeUInt32LE(crc, 14);
		header.writeUInt32LE(compressed, 18);
		header.writeUInt32LE(size, 22);
		header.writeUInt16LE(name.length, 26);

		return Buffer.concat([header, name]);
	}

	private centralHeader(entry: Entry): Buffer {
		const header = Buffer.alloc(46);
		header.writeUInt32LE(CENTRAL_ENTRY, 0);
		header.writeUInt16LE(20, 4);
		header.writeUInt16LE(20, 6);
		header.writeUInt16LE(entry.flags, 8);
		header.writeUInt16LE(entry.method, 10);
		header.writeUInt16LE(this.time[0], 12);
		header.writeUInt16LE(this.time[1], 14);
		header.writeUInt32LE(entry.crc, 16);
		header.writeUInt32LE(entry.compressed, 20);
		header.writeUInt32LE(entry.size, 24);
		header.writeUInt16LE(entry.name.length, 28);
		header.writeUInt32LE(entry.offset, 42);

		return Buffer.concat([header, entry.name]);
	}

	private write(bytes: Buffer): void {
		this.written += bytes.length;
		this.file.write(bytes);
	}
}

/** The metadata and the records of a `.mcpr`, after checking the recording against its CRC entry. */
export const readMcpr = (bytes: Uint8Array): Replay => {
	const zip = Zip.read(bytes);
	const recording = zip.file(RECORDING);

	if (zip.has(RECORDING_CRC) && zip.file(RECORDING_CRC).toString() !== String(crc32(recording))) throw new Error(`${RECORDING} does not match ${RECORDING_CRC}`);

	// SAFETY: the file is the JSON this module writes; dump shows it as read.
	const metadata = JSON.parse(zip.file(METADATA).toString()) as ReplayMetaData;

	return { metadata, records: [...readRecords(recording)] };
};
