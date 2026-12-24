import { inflateSync } from "node:zlib";

/** The value of the VarInt at `at` and the bytes it takes, or undefined when `bytes` ends inside it. */
export const readVarInt = (bytes: Uint8Array, at: number): readonly [number, number] | undefined => {
	let value = 0;

	for (let index = at; index < bytes.length; index += 1) {
		const shift = (index - at) * 7;

		if (shift > 28) throw new Error("a VarInt is longer than 5 bytes");

		const byte = bytes[index] ?? 0;

		value |= (byte & 0x7f) << shift;

		if ((byte & 0x80) === 0) return [value, index + 1 - at];
	}

	return undefined;
};

export const varInt = (value: number): Buffer => {
	const out: Array<number> = [];
	let rest = value >>> 0;

	while (rest >= 0x80) {
		out.push((rest & 0x7f) | 0x80);
		rest >>>= 7;
	}

	out.push(rest);

	return Buffer.from(out);
};

/** The longest frame the game's 21-bit length can name, and the longest packet it inflates one to. */
const MAX_FRAME_BYTES = 2_097_151;

const MAX_PACKET_BYTES = 8_388_608;

const packetSize = (size: number, most: number): number => {
	if (size < 0 || size > most) throw new Error(`a packet of ${size} bytes, not 0 to ${most}`);

	return size;
};

/** Splits a TCP byte stream into frames, the bytes after each frame's VarInt length. Throws at a length no frame has. */
export class Frames {
	private chunks: Array<Buffer> = [];
	private buffered = 0;
	private needed = 0;

	push(chunk: Buffer): ReadonlyArray<Buffer> {
		this.chunks.push(chunk);
		this.buffered += chunk.length;

		if (this.buffered < this.needed) return [];

		const bytes = this.chunks.length === 1 ? chunk : Buffer.concat(this.chunks);
		const frames: Array<Buffer> = [];
		let at = 0;
		this.needed = 0;

		for (;;) {
			const length = readVarInt(bytes, at);

			if (length === undefined) break;

			const [named, used] = length;
			const size = packetSize(named, MAX_FRAME_BYTES);

			if (at + used + size > bytes.length) {
				this.needed = used + size;
				break;
			}

			frames.push(bytes.subarray(at + used, at + used + size));
			at += used + size;
		}

		const rest = bytes.subarray(at);
		this.chunks = rest.length === 0 ? [] : [Buffer.from(rest)];
		this.buffered = rest.length;

		return frames;
	}
}

/** The packet (VarInt id and body) in `frame`: as it is without compression (`threshold` below 0), else after the data length, inflated when that is not 0. */
export const framePacket = (frame: Buffer, threshold: number): Buffer => {
	if (threshold < 0) return frame;

	const header = readVarInt(frame, 0);

	if (header === undefined) throw new Error("a compressed frame ends inside its data length");

	const [dataLength, used] = header;
	const body = frame.subarray(used);

	if (dataLength === 0) return body;

	const packet = inflateSync(body, { maxOutputLength: packetSize(dataLength, MAX_PACKET_BYTES) });

	if (packet.length !== dataLength) throw new Error(`a frame inflated to ${packet.length} bytes, not the ${dataLength} it names`);

	return packet;
};

/** Reads a packet's fields in order. */
export class PacketReader {
	private at = 0;

	constructor(private readonly bytes: Buffer) {}

	varInt(): number {
		const read = readVarInt(this.bytes, this.at);

		if (read === undefined) throw new Error("a packet ends inside a VarInt");

		this.at += read[1];

		return read[0];
	}

	string(): string {
		const length = this.varInt();
		const text = this.bytes.toString("utf8", this.at, this.at + length);
		this.at += length;

		return text;
	}

	uuid(): Buffer {
		return this.take(16);
	}

	u16(): number {
		return this.take(2).readUInt16BE(0);
	}

	i32(): number {
		return this.take(4).readInt32BE(0);
	}

	f32(): number {
		return this.take(4).readFloatBE(0);
	}

	f64(): number {
		return this.take(8).readDoubleBE(0);
	}

	u8(): number {
		return this.take(1).readUInt8(0);
	}

	i8(): number {
		return this.take(1).readInt8(0);
	}

	i16(): number {
		return this.take(2).readInt16BE(0);
	}

	bool(): boolean {
		return this.u8() !== 0;
	}

	raw(length: number): Buffer {
		return this.take(length);
	}

	get offset(): number {
		return this.at;
	}

	skip(length: number): void {
		this.take(length);
	}

	/** The bytes not read yet. */
	rest(): Buffer {
		return this.take(this.bytes.length - this.at);
	}

	private take(length: number): Buffer {
		if (this.at + length > this.bytes.length) throw new Error("a packet ends inside a field");

		const field = this.bytes.subarray(this.at, this.at + length);
		this.at += length;

		return field;
	}
}

export const f64 = (value: number): Buffer => {
	const out = Buffer.alloc(8);
	out.writeDoubleBE(value);

	return out;
};

export const f32 = (value: number): Buffer => {
	const out = Buffer.alloc(4);
	out.writeFloatBE(value);

	return out;
};

/** An angle in degrees as the protocol's one-byte angle, 256 steps a turn. */
export const angle = (degrees: number): Buffer => Buffer.from([Math.floor((degrees * 256) / 360) & 0xff]);

/** The uncompressed packet with id `id` and the fields `fields`. */
export const packet = (id: number, ...fields: ReadonlyArray<Uint8Array>): Buffer => Buffer.concat([varInt(id), ...fields]);

/** Minecraft 1.21.11; the packet ids below are this protocol's. */
export const PROTOCOL = 774;

export const MC_VERSION = "1.21.11";

export const Clientbound = {
	loginSuccess: 0x02,
	loginCompression: 0x03,
	finishConfiguration: 0x03,
	addEntity: 0x01,
	animate: 0x02,
	chunkBatchStart: 0x0c,
	containerClose: 0x11,
	containerSetContent: 0x12,
	containerSetSlot: 0x14,
	entityPositionSync: 0x23,
	levelChunkWithLight: 0x2c,
	login: 0x30,
	openScreen: 0x39,
	playerInfoRemove: 0x43,
	playerInfoUpdate: 0x44,
	respawn: 0x50,
	rotateHead: 0x51,
	setCursorItem: 0x5e,
	setEntityData: 0x61,
	setEquipment: 0x64,
	setHeldSlot: 0x67,
	setPlayerInventory: 0x6a,
	startConfiguration: 0x74,
} as const;

export const Serverbound = {
	intention: 0x00,
	loginStart: 0x00,
	loginAcknowledged: 0x03,
	finishConfiguration: 0x03,
	configurationAcknowledged: 0x0f,
	containerClick: 0x11,
	movePosition: 0x1d,
	movePositionRotation: 0x1e,
	moveRotation: 0x1f,
	setCarriedItem: 0x34,
	swing: 0x3c,
} as const;

export type Phase = "login" | "configuration" | "play";

export interface PhasedPacket {
	readonly phase: Phase;
	readonly id: number;
}

/** Follows the phase of the clientbound packets, one packet at a time, and keeps what a replay's metadata needs: the player's UUID and entity id. */
export class ClientboundPhases {
	phase: Phase = "login";
	uuid = Buffer.alloc(16);
	entityId = -1;

	/** The phase and the id of `packet`, read before the phase changes that it makes. */
	read(packet: Buffer): PhasedPacket {
		const reader = new PacketReader(packet);
		const id = reader.varInt();
		const phase = this.phase;

		if (phase === "login" && id === Clientbound.loginSuccess) {
			this.uuid = Buffer.from(reader.uuid());
			this.phase = "configuration";
		} else if (phase === "configuration" && id === Clientbound.finishConfiguration) {
			this.phase = "play";
		} else if (phase === "play" && id === Clientbound.startConfiguration) {
			this.phase = "configuration";
		} else if (phase === "play" && id === Clientbound.login) {
			this.entityId = reader.i32();
		}

		return { phase, id };
	}

	get uuidText(): string {
		const hex = this.uuid.toString("hex");

		return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
	}
}
