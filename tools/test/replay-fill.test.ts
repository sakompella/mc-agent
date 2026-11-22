import { expect, test } from "bun:test";
import { createDeserializer, states } from "minecraft-protocol";
import { packet, varInt } from "../src/mc-wire.ts";
import { PlayerEquipment } from "../src/replay-fill.ts";

/** Packets captured on lamo (1.21.11) while RCON put items in the player's slots and the bridge switched hotbar slots and equipped a chestplate in the inventory screen. */
const CAPTURED = {
	/** Set Container Content of the inventory window: an item with a component in hotbar slot 0 (window slot 36), four of another in slot 37. */
	content: "1200012e000000000000000000000000000000000000000000000000000000000000000000000000019c070100030c0486010000000000000000000000",
	sword: "140005002401a8070000",
	goldenAxe: "140006002501a1070000",
	helmet: "140008000501c6070000",
	chestplateInSlot9: "14000b000901cb070000",
	heldSlot1: "340001",
	clickSlot9: "11000b000900000100090001cb07010000",
	clickSlot6: "11000b0006000001000601cb0701000000",
};

const ENTITY = 42;

const equip = (...slots: ReadonlyArray<readonly [number, string]>): Buffer =>
	packet(0x64, varInt(ENTITY), ...slots.flatMap(([slot, item], index) => [Buffer.from([index < slots.length - 1 ? slot | 0x80 : slot]), Buffer.from(item, "hex")]));

test("Set Equipment follows the held hotbar slot, the offhand and the armour slots from the inventory packets and the player's clicks", () => {
	const equipment = new PlayerEquipment();
	const server = (hex: string) => equipment.clientbound(Number.parseInt(hex.slice(0, 2), 16), Buffer.from(hex, "hex"));
	const client = (hex: string) => equipment.serverbound(Number.parseInt(hex.slice(0, 2), 16), Buffer.from(hex, "hex"));
	const shown = () => equipment.equipment(ENTITY);

	server(CAPTURED.content);
	expect(shown()).toEqual(equip([0, "019c070100030c"]));
	expect(shown()).toBeUndefined();
	server(CAPTURED.sword);
	expect(shown()).toEqual(equip([0, "01a8070000"]));
	server(CAPTURED.goldenAxe);
	expect(shown()).toBeUndefined();
	server(CAPTURED.helmet);
	expect(shown()).toEqual(equip([5, "01c6070000"]));
	client(CAPTURED.heldSlot1);
	expect(shown()).toEqual(equip([0, "01a1070000"]));
	server(CAPTURED.chestplateInSlot9);
	client(CAPTURED.clickSlot9);
	expect(shown()).toBeUndefined();
	client(CAPTURED.clickSlot6);
	expect(shown()).toEqual(equip([4, "01cb070000"]));

	equipment.unshown();

	const all = shown() ?? Buffer.alloc(0);
	const parsed = createDeserializer({ state: states.PLAY, isServer: false, version: "1.21.11", customPackets: {} }).parsePacketBuffer(all);

	expect(parsed.data.name).toBe("entity_equipment");
	expect(parsed.data.params.equipments.map((each: { slot: number; item: { itemId: number } }) => [each.slot, each.item.itemId])).toEqual([
		[0, 0x3a1],
		[4, 0x3cb],
		[5, 0x3c6],
	]);
});
