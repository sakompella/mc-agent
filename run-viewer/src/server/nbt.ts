/** Minecraft's NBT, as the game writes it to region files and `level.dat`: big-endian, named tags. A compound reads as a plain object, a list as an array, a long as a bigint and a long array as a `BigInt64Array`. */

export type Tag = number | bigint | string | Int8Array | Int32Array | BigInt64Array | ReadonlyArray<Tag> | Compound;

export interface Compound {
	readonly [name: string]: Tag;
}

const END = 0;

const COMPOUND = 10;

class Reader {
	at = 0;

	constructor(readonly view: DataView) {}

	byte(): number {
		this.at += 1;

		return this.view.getInt8(this.at - 1);
	}

	short(): number {
		this.at += 2;

		return this.view.getInt16(this.at - 2);
	}

	int(): number {
		this.at += 4;

		return this.view.getInt32(this.at - 4);
	}

	long(): bigint {
		this.at += 8;

		return this.view.getBigInt64(this.at - 8);
	}

	string(): string {
		const length = this.view.getUint16(this.at);
		const start = this.view.byteOffset + this.at + 2;
		this.at += 2 + length;

		return new TextDecoder().decode(new Uint8Array(this.view.buffer, start, length));
	}

	/** A long array, its bytes turned to the host's order (little-endian, as every host the viewer runs on). */
	longs(length: number): BigInt64Array {
		const bytes = new Uint8Array(length * 8);
		const source = new Uint8Array(this.view.buffer, this.view.byteOffset + this.at, length * 8);

		for (let index = 0; index < bytes.length; index += 1) bytes[index] = source[index + 7 - 2 * (index % 8)] ?? 0;
		this.at += length * 8;

		return new BigInt64Array(bytes.buffer);
	}

	payload(type: number): Tag {
		switch (type) {
			case 1:
				return this.byte();
			case 2:
				return this.short();
			case 3:
				return this.int();
			case 4:
				return this.long();
			case 5:
				this.at += 4;

				return this.view.getFloat32(this.at - 4);
			case 6:
				this.at += 8;

				return this.view.getFloat64(this.at - 8);
			case 7:
				return Int8Array.from({ length: this.int() }, () => this.byte());
			case 8:
				return this.string();
			case 9: {
				const of = this.byte();

				return Array.from({ length: Math.max(0, this.int()) }, () => this.payload(of));
			}

			case COMPOUND:
				return this.compound();
			case 11:
				return Int32Array.from({ length: this.int() }, () => this.int());
			case 12:
				return this.longs(this.int());
			default:
				throw new Error(`NBT: unknown tag type ${type} at byte ${this.at}`);
		}
	}

	compound(): Compound {
		const fields: Record<string, Tag> = {};

		for (let type = this.byte(); type !== END; type = this.byte()) fields[this.string()] = this.payload(type);

		return fields;
	}
}

/** The root compound of an uncompressed NBT document. */
export const readNbt = (bytes: Uint8Array): Compound => {
	const reader = new Reader(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));

	if (reader.byte() !== COMPOUND) throw new Error("NBT: the root is not a compound");
	reader.string();

	return reader.compound();
};
