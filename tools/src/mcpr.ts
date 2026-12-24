import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { finished } from "node:stream/promises";
import { constants, crc32, createDeflateRaw, createInflateRaw } from "node:zlib";
import { type ClientboundPhases, MC_VERSION, PROTOCOL } from "./mc-wire.ts";

export const RECORDING = "recording.tmcpr";

export const METADATA = "metaData.json";

/** ReplayMod checks its cache of a replay against this entry: the recording's CRC-32 as a decimal number. */
export const RECORDING_CRC = "recording.tmcpr.crc32";

/** The first entry, ours: the connection's start, so its records map to wall-clock time while it is still open (a `.part` has no metadata yet). ReplayMod ignores it. */
export const CONNECTION = "connection.json";

const GENERATOR = "lamo replay-proxy";

export interface Connection {
	/** Milliseconds since the epoch at the recording's time 0. */
	readonly date: number;
	readonly player: string;
	readonly serverName: string;
	/** When the connection began; the same in every part of it. */
	readonly start: number;
	/** Which part of the connection the file is, from 0: a long connection is written as parts, each beginning at a Respawn (`tools/src/replay-proxy.ts`). */
	readonly part: number;
}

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

export const metaData = (connection: Connection, phases: ClientboundPhases, duration: number): ReplayMetaData => ({
	singleplayer: false,
	serverName: connection.serverName,
	duration,
	date: connection.date,
	mcversion: MC_VERSION,
	fileFormat: "MCPR",
	fileFormatVersion: 14,
	protocol: PROTOCOL,
	generator: GENERATOR,
	selfId: phases.entityId,
	players: [phases.uuidText],
});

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

const LOCAL_ENTRY = 0x04034b50;

const DATA_DESCRIPTOR = 0x08074b50;

const CENTRAL_ENTRY = 0x02014b50;

const END_OF_DIRECTORY = 0x06054b50;

/** Bit 3: sizes and CRC follow the data; bit 11: the name is UTF-8. */
const STREAMED_FLAGS = 0x0808;

const UTF8_FLAG = 0x0800;

const STORED = 0;

const DEFLATED = 8;

/** How often the deflated recording is flushed to the file, so a `.part` can be read up to about this long ago. */
const FLUSH_MS = 1000;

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
 * A `.mcpr` written while the recording goes on, in `PATH.part`: `connection.json`, then `recording.tmcpr` deflated straight into the zip and flushed every second, so memory stays flat
 * and the open file can be read. `finish` adds `metaData.json` and the CRC entry, writes the zip directory and renames the file to PATH. Zip64 is not written, so an archive stops at 4 GiB.
 * Once the file cannot be written (a full disk), `record` and `finish` throw why, and the `.part` keeps what reached it.
 */
export class McprWriter {
	private readonly file;
	private readonly deflate = createDeflateRaw();
	private readonly time: readonly [number, number];
	private readonly entries: Array<Entry> = [];
	private readonly recordingOffset: number;
	private readonly flusher: ReturnType<typeof setInterval>;
	private written = 0;
	private crc = 0;
	private size = 0;
	private compressed = 0;
	private unflushed = false;
	private failure: Error | undefined;

	constructor(
		readonly path: string,
		connection: Connection,
	) {
		this.file = createWriteStream(`${path}.part`);
		this.file.on("error", (error) => {
			this.failure ??= error;
			clearInterval(this.flusher);
		});
		this.time = dosTime(new Date(connection.date));
		this.stored(CONNECTION, Buffer.from(JSON.stringify(connection)));
		this.recordingOffset = this.written;
		this.write(this.localHeader(Buffer.from(RECORDING), STREAMED_FLAGS, DEFLATED, 0, 0, 0));
		this.deflate.on("data", (chunk: Buffer) => {
			this.compressed += chunk.length;
			this.write(chunk);
		});
		this.flusher = setInterval(() => {
			if (this.unflushed) this.deflate.flush(constants.Z_SYNC_FLUSH);

			this.unflushed = false;
		}, FLUSH_MS);
		this.flusher.unref();
	}

	record(time: number, packet: Uint8Array): void {
		if (this.failure !== undefined) throw this.failure;

		const bytes = recordBytes(time, packet);
		this.crc = crc32(bytes, this.crc);
		this.size += bytes.length;
		this.unflushed = true;
		this.deflate.write(bytes);
	}

	/** Ends the recording and adds `metaData.json`, its CRC and `entries`, stored entries ReplayMod does not read (name and content). */
	async finish(metadata: ReplayMetaData, entries: ReadonlyArray<readonly [string, Buffer]> = []): Promise<void> {
		clearInterval(this.flusher);

		const ended = once(this.deflate, "end");
		this.deflate.end();
		await ended;

		const descriptor = Buffer.alloc(16);
		descriptor.writeUInt32LE(DATA_DESCRIPTOR, 0);
		descriptor.writeUInt32LE(this.crc, 4);
		descriptor.writeUInt32LE(this.compressed, 8);
		descriptor.writeUInt32LE(this.size, 12);
		this.write(descriptor);
		this.entries.push({ name: Buffer.from(RECORDING), flags: STREAMED_FLAGS, method: DEFLATED, crc: this.crc, compressed: this.compressed, size: this.size, offset: this.recordingOffset });
		this.stored(METADATA, Buffer.from(JSON.stringify(metadata)));

		for (const [name, data] of entries) this.stored(name, data);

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
		this.file.end();
		await finished(this.file);
		await rename(`${this.path}.part`, this.path);
	}

	/** Stops writing and removes the `.part`. */
	async abandon(): Promise<void> {
		clearInterval(this.flusher);
		this.deflate.removeAllListeners("data");
		this.deflate.destroy();

		this.file.destroy();
		await finished(this.file).catch(() => undefined);
		await rm(`${this.path}.part`, { force: true });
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

export interface OpenReplay {
	readonly connection: Connection;
	/** The records in order, read and inflated as they are asked for; a `.part` ends at its last whole record. */
	readonly records: () => AsyncGenerator<ReplayRecord>;
}

/** Reads the local zip header at `offset`: the entry's name, where its data starts and, when stored, its size. */
const localEntry = async (path: string, offset: number) => {
	const handle = await open(path);

	try {
		const header = Buffer.alloc(30);
		await handle.read(header, 0, 30, offset);

		if (header.readUInt32LE(0) !== LOCAL_ENTRY) throw new Error(`${path}: no zip entry at byte ${offset}`);

		const nameLength = header.readUInt16LE(26);
		const start = offset + 30 + nameLength + header.readUInt16LE(28);
		const name = Buffer.alloc(nameLength);
		await handle.read(name, 0, nameLength, offset + 30);

		const size = header.readUInt32LE(18);
		const data = Buffer.alloc(header.readUInt16LE(8) === STORED ? size : 0);
		await handle.read(data, 0, data.length, start);

		return { name: name.toString(), start, end: start + size, data };
	} finally {
		await handle.close();
	}
};

/** A `.mcpr` or `.mcpr.part` this module wrote: `connection.json`, then the recording, read in order from the entries' local headers, so the zip directory is not needed. */
export const openReplay = async (path: string): Promise<OpenReplay> => {
	const first = await localEntry(path, 0);

	if (first.name !== CONNECTION) throw new Error(`${path}: the first entry is ${first.name}, not ${CONNECTION}`);

	// SAFETY: the entry is the JSON McprWriter writes.
	const connection = JSON.parse(first.data.toString()) as Connection;
	const recording = await localEntry(path, first.end);

	if (recording.name !== RECORDING) throw new Error(`${path}: the second entry is ${recording.name}, not ${RECORDING}`);

	const records = async function* (): AsyncGenerator<ReplayRecord> {
		const inflate = createReadStream(path, { start: recording.start }).pipe(createInflateRaw());
		let pending: Buffer = Buffer.alloc(0);

		try {
			for await (const chunk of inflate) {
				// SAFETY: an inflate stream without an encoding yields Buffers.
				pending = pending.length === 0 ? (chunk as Buffer) : Buffer.concat([pending, chunk as Buffer]);

				let at = 0;

				while (at + 8 <= pending.length && at + 8 + pending.readInt32BE(at + 4) <= pending.length) {
					const length = pending.readInt32BE(at + 4);

					yield { time: pending.readInt32BE(at), packet: pending.subarray(at + 8, at + 8 + length) };
					at += 8 + length;
				}

				pending = pending.subarray(at);
			}
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "Z_BUF_ERROR")) throw error;
		} finally {
			inflate.destroy();
		}
	};

	return { connection, records };
};
