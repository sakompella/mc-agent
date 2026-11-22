import { createDeserializer, states } from "minecraft-protocol";
import { Clientbound, MC_VERSION, packet, PacketReader, Serverbound, varInt } from "./mc-wire.ts";

/** minecraft-protocol's reader of 1.21.11's play packets, used for the length of a Slot: its components carry no length. */
const { proto }: { readonly proto: { readonly read: (bytes: Buffer, at: number, type: "Slot") => { readonly size: number } } } = createDeserializer({
	state: states.PLAY,
	isServer: false,
	version: MC_VERSION,
	customPackets: {},
});

const EMPTY = Buffer.from([0]);

/** The slots of the player's inventory window (window 0): crafting 0-4, armour 5-8 (head to feet), main 9-35, hotbar 36-44, offhand 45. */
const HOTBAR = 36;

const OFFHAND = 45;

/** Set Equipment's slots (mainhand 0, offhand 1, feet 2, legs 3, chest 4, head 5) and the inventory window's slot each shows; the mainhand is the held hotbar slot. */
const EQUIPMENT: ReadonlyArray<readonly [number, (held: number) => number]> = [
	[0, (held) => HOTBAR + held],
	[1, () => OFFHAND],
	[2, () => 8],
	[3, () => 7],
	[4, () => 6],
	[5, () => 5],
];

/** The inventory window's slot of an index of Set Player Inventory, which counts hotbar 0-8, main 9-35, feet to head 36-39 and offhand 40. */
const fromInventoryIndex = (index: number): number | undefined => {
	if (index < 9) return HOTBAR + index;

	if (index < 36) return index;

	if (index < 40) return 44 - index;

	return index === 40 ? OFFHAND : undefined;
};

/** The item id of a Slot, undefined for an empty one. */
const itemId = (slot: Buffer): number | undefined => {
	const reader = new PacketReader(slot);

	return reader.varInt() === 0 ? undefined : reader.varInt();
};

/**
 * What the recording player holds and wears, from the packets the proxy sees: the server sends the player its inventory but never its own Set Equipment, so the
 * replay would show the player empty-handed. A container's window ends with the player's main inventory and hotbar, so those slots are followed there too.
 */
export class PlayerEquipment {
	private readonly slots = new Map<number, Buffer>();
	/** The number of slots of each container window, from its Set Container Content. */
	private readonly windows = new Map<number, number>();
	/** The latest Slot of each item id the server sent: a click names its items by hashes only, and a stack it moved is taken to be the one the server last sent. */
	private readonly items = new Map<number, Buffer>();
	private shown = new Map<number, Buffer>();
	private held = 0;

	clientbound(id: number, bytes: Buffer): void {
		const reader = new PacketReader(bytes);
		reader.varInt();

		if (id === Clientbound.containerSetContent) {
			const window = reader.varInt();
			reader.varInt();

			const count = reader.varInt();

			if (window !== 0) this.windows.set(window, count);

			for (let slot = 0; slot < count; slot += 1) {
				const at = reader.offset;
				const item = bytes.subarray(at, at + proto.read(bytes, at, "Slot").size);
				reader.skip(item.length);
				this.put(this.inventorySlot(window, slot), item);
			}
		} else if (id === Clientbound.containerSetSlot) {
			const window = reader.varInt();
			reader.varInt();
			this.put(this.inventorySlot(window, reader.i16()), reader.rest());
		} else if (id === Clientbound.setPlayerInventory) {
			this.put(fromInventoryIndex(reader.varInt()), reader.rest());
		} else if (id === Clientbound.setHeldSlot) {
			this.held = reader.varInt();
		}
	}

	serverbound(id: number, bytes: Buffer): void {
		const reader = new PacketReader(bytes);
		reader.varInt();

		if (id === Serverbound.setCarriedItem) {
			this.held = reader.i16();
		} else if (id === Serverbound.containerClick) {
			const window = reader.varInt();
			reader.varInt();
			reader.i16();
			reader.u8();
			reader.varInt();

			for (let changes = reader.varInt(); changes > 0; changes -= 1) {
				const slot = this.inventorySlot(window, reader.i16());
				const item = reader.u8() === 0 ? EMPTY : this.hashed(reader);

				if (slot !== undefined) this.slots.set(slot, item);
			}
		}
	}

	/** Set Equipment for `entity` with each slot that changed since the last, undefined when none did. */
	equipment(entity: number): Buffer | undefined {
		const changed = EQUIPMENT.flatMap(([slot, from]) => {
			const item = this.slots.get(from(this.held)) ?? EMPTY;

			return item.equals(this.shown.get(slot) ?? EMPTY) ? [] : [[slot, item] as const];
		});

		if (changed.length === 0) return undefined;

		for (const [slot, item] of changed) this.shown.set(slot, item);

		return packet(Clientbound.setEquipment, varInt(entity), ...changed.flatMap(([slot, item], index) => [Buffer.from([index < changed.length - 1 ? slot | 0x80 : slot]), item]));
	}

	/** The entity was added again (after a Respawn): its next Set Equipment carries all it wears. */
	unshown(): void {
		this.shown = new Map();
	}

	private put(slot: number | undefined, item: Buffer): void {
		const id = itemId(item);

		if (id !== undefined) this.items.set(id, Buffer.from(item));

		if (slot !== undefined) this.slots.set(slot, Buffer.from(item));
	}

	/** A click's Hashed Slot as a Slot: the server's latest stack of that item with the click's count, else the bare item. */
	private hashed(reader: PacketReader): Buffer {
		const id = reader.varInt();
		const count = reader.varInt();

		for (let added = reader.varInt(); added > 0; added -= 1) {
			reader.varInt();
			reader.i32();
		}

		for (let removed = reader.varInt(); removed > 0; removed -= 1) reader.varInt();

		const known = this.items.get(id);

		if (known === undefined) return Buffer.concat([varInt(count), varInt(id), varInt(0), varInt(0)]);

		const rest = new PacketReader(known);
		rest.varInt();

		return Buffer.concat([varInt(count), rest.rest()]);
	}

	/** The inventory window's slot that `slot` of `window` is, if it is one of the player's: a container's last 36 slots are main 9-35, then hotbar 36-44. */
	private inventorySlot(window: number, slot: number): number | undefined {
		if (window === 0) return slot;

		const size = this.windows.get(window);
		const index = size === undefined ? -1 : slot - (size - 36);

		if (index < 0 || index >= 36) return undefined;

		return index + 9;
	}
}
