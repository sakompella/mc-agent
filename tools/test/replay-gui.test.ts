import { expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guiAt, HOTBAR } from "../src/gui-state.ts";
import { packet, varInt } from "../src/mc-wire.ts";
import { CLICKS, guiTimeline } from "../src/replay-gui.ts";
import { zipOf } from "../src/testing/zip-fixture.ts";
import { Zip } from "../src/zip.ts";

/** The first two minutes of a T13 run's replay (lamo_b, 2026-11-22), kept to its phase changes and GUI packets: the player crafts at a crafting table from 82 s. */
const FIXTURE = join(import.meta.dir, "fixtures", "crafting.mcpr");

const OAK_PLANKS = 36;

const i16 = (value: number): Buffer => {
	const out = Buffer.alloc(2);
	out.writeInt16BE(value);

	return out;
};

/** A click's item as the client sends it: present, id, count, no components. */
const hashed = (item: number, count: number): Buffer => Buffer.concat([Buffer.from([1]), varInt(item), varInt(count), varInt(0), varInt(0)]);

test("a replay's screen packets fold into the GUI at a time: the crafting table, its result slot, the inventory and the hotbar slot in hand", async () => {
	const timeline = await guiTimeline(FIXTURE);
	const opened = timeline.events.find((event) => event.kind === "open_screen");

	expect(timeline).toMatchObject({ clicks: false, unread: 0 });
	expect(opened).toMatchObject({ window: 1, menu: "minecraft:crafting", title: "container.crafting" });

	const at = (opened?.at ?? 0) + 1100;
	const state = guiAt(timeline.events, at);

	expect(state.screen).toMatchObject({ window: 1, menu: "minecraft:crafting" });
	expect(state.screen?.slots[0]).toEqual({ item: "minecraft:oak_slab", count: 6 });
	expect(state.selected).toBe(6);
	expect(state.inventory.slice(HOTBAR, HOTBAR + 9)).toEqual([
		{ item: "minecraft:oak_log", count: 3 },
		null,
		null,
		null,
		null,
		null,
		null,
		{ item: "minecraft:stick", count: 8 },
		{ item: "minecraft:oak_planks", count: 8 },
	]);
	expect(guiAt(timeline.events, at + 2000).inventory[HOTBAR + 6]).toEqual({ item: "minecraft:wooden_pickaxe", count: 1 });
	expect(guiAt(timeline.events, (opened?.at ?? 0) - 1).screen).toBeNull();
});

test("the player's clicks stored beside the recording are read on its clock and fill the slots they change", async () => {
	const zip = Zip.read(await readFile(FIXTURE));
	const opened = (await guiTimeline(FIXTURE)).events.find((event) => event.kind === "open_screen");
	const time = (opened?.at ?? 0) - JSON.parse(zip.file("connection.json").toString()).date + 500;

	const lines = [
		{ time, packet: "window_click", data: packet(0x11, varInt(1), varInt(5), i16(1), Buffer.from([0]), varInt(0), varInt(1), i16(1), hashed(OAK_PLANKS, 1), hashed(OAK_PLANKS, 4)) },
		{ time: time + 100, packet: "held_item_slot", data: packet(0x34, i16(2)) },
		{ time: time + 200, packet: "close_window", data: packet(0x12, varInt(1)) },
	].map(({ data, ...line }) => JSON.stringify({ ...line, data: data.toString("base64") }));

	const path = join(await mkdtemp(join(tmpdir(), "replay-gui-")), "lamo_b.mcpr");
	await writeFile(path, zipOf([...zip.names.map((name) => [name, zip.file(name), name === "recording.tmcpr"] as const), [CLICKS, Buffer.from(`${lines.join("\n")}\n`)]], false));

	const timeline = await guiTimeline(path);
	const clicked = guiAt(timeline.events, (opened?.at ?? 0) + 650);

	expect(timeline.clicks).toBe(true);
	expect(clicked.screen?.slots[1]).toEqual({ item: "minecraft:oak_planks", count: 1 });
	expect(clicked.cursor).toEqual({ item: "minecraft:oak_planks", count: 4 });
	expect(clicked.selected).toBe(2);
	expect(clicked.recent.findLast((event) => event.kind === "player_container_click")).toMatchObject({ window: 1, slot: 1, button: 0, mode: 0 });
	expect(guiAt(timeline.events, (opened?.at ?? 0) + 750).screen).toBeNull();
});
