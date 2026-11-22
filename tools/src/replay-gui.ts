import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Console, Effect, Option, Predicate, Schema } from "effect";
import { Argument, Command } from "effect/cli";
import { type GuiEvent, GuiTimeline, MENUS, type Slot } from "./gui-state.ts";
import { ClientboundPhases, PacketReader } from "./mc-wire.ts";
import { openReplay } from "./mcpr.ts";
import { runTool } from "./tool.ts";
import { Zip } from "./zip.ts";

/** The player's own GUI packets, stored in a run's replay beside the recording: one JSON object a line, `{time, packet, data}` (`docs/LIVE_TESTS.md`, "Replays"). */
export const CLICKS = "clicks.jsonl";

/** Clientbound play packets of 1.21.11 (minecraft-data's `protocol.json`) that change the player's GUI. */
const Clientbound = {
	containerClose: 0x11,
	containerSetContent: 0x12,
	containerSetSlot: 0x14,
	openScreen: 0x39,
	setCursorItem: 0x5e,
	setCarriedItem: 0x67,
	setPlayerInventory: 0x6a,
} as const;

const itemNames = (): ReadonlyArray<string> => {
	const data = join(dirname(Bun.fileURLToPath(import.meta.resolve("minecraft-data/package.json"))), "minecraft-data", "data", "pc", "1.21.11", "items.json");
	// SAFETY: minecraft-data's items.json is an array of items with a numeric id and a name.
	const items = JSON.parse(readFileSync(data, "utf8")) as ReadonlyArray<{ readonly id: number; readonly name: string }>;
	const names: Array<string> = [];

	for (const item of items) names[item.id] = `minecraft:${item.name}`;

	return names;
};

let names: ReadonlyArray<string> | undefined;

/** The game id of an item's protocol id, or `#ID` for one minecraft-data does not know. */
export const itemName = (id: number): string => {
	names ??= itemNames();

	return names[id] ?? `#${id}`;
};

class Unread extends Error {}

/** Network NBT with no root name: the text of a text component (its `text` or `translate`), and nothing for any other tag. */
const nbtText = (reader: PacketReader): string => {
	const tag = reader.u8();

	return tag === 0 ? "" : textOf(nbtValue(reader, tag));
};

type Nbt = string | number | ReadonlyArray<Nbt> | ReadonlyMap<string, Nbt>;

const textOf = (value: Nbt): string => {
	if (Predicate.isString(value)) return value;

	if (!(value instanceof Map)) return "";
	const own = value.get("text") ?? value.get("translate");

	return Predicate.isString(own) ? own : "";
};

const nbtString = (reader: PacketReader): string => reader.raw(reader.u16()).toString("utf8");

const nbtValue = (reader: PacketReader, tag: number): Nbt => {
	switch (tag) {
		case 1:
			return reader.i8();
		case 2:
			return reader.i16();
		case 3:
			return reader.i32();
		case 4:
			reader.skip(8);

			return 0;
		case 5:
			return reader.f32();
		case 6:
			return reader.f64();
		case 7:
			reader.skip(reader.i32());

			return 0;
		case 8:
			return nbtString(reader);
		case 9: {
			const inner = reader.u8();

			return Array.from({ length: Math.max(0, reader.i32()) }, () => nbtValue(reader, inner));
		}

		case 10: {
			const fields = new Map<string, Nbt>();

			for (let inner = reader.u8(); inner !== 0; inner = reader.u8()) fields.set(nbtString(reader), nbtValue(reader, inner));

			return fields;
		}

		case 11:
			reader.skip(4 * reader.i32());

			return 0;
		case 12:
			reader.skip(8 * reader.i32());

			return 0;
		default:
			throw new Unread(`NBT tag ${tag}`);
	}
};

const times = (count: number, read: () => void): void => {
	for (let index = 0; index < count; index += 1) read();
};

/**
 * Reads past one data component of an item stack, by its id in the `SlotComponentType` registry: those an early game's items carry (damage, names, enchantments, the
 * flags). Any other stops the stack's reading.
 */
const skipComponent = (reader: PacketReader, type: number): void => {
	switch (type) {
		case 0:
		case 6:
		case 9:
		case 22:
			nbtText(reader);
			break;
		case 1:
		case 2:
		case 3:
		case 12:
		case 19:
		case 44:
			reader.varInt();
			break;
		case 4:
		case 20:
		case 34:
			break;
		case 11:
			times(reader.varInt(), () => nbtText(reader));
			break;
		case 13:
		case 41:
			times(reader.varInt(), () => {
				reader.varInt();
				reader.varInt();
			});
			break;
		case 21:
			reader.bool();
			break;
		case 42:
			reader.i32();
			break;
		default:
			throw new Unread(`item component ${type}`);
	}
};

/** An item stack: count, then when not 0 the item's id and its added and removed components. The id and count are kept even when a component does not read (`Unread`, with them). */
class PartialStack extends Unread {
	constructor(readonly kept: Slot) {
		super("an item component the decoder does not read");
	}
}

const stack = (reader: PacketReader): Slot => {
	const count = reader.varInt();

	if (count <= 0) return null;
	const item = { item: itemName(reader.varInt()), count };
	const added = reader.varInt();
	const removed = reader.varInt();

	try {
		times(added, () => skipComponent(reader, reader.varInt()));
		times(removed, () => reader.varInt());
	} catch (error) {
		if (error instanceof Unread) throw new PartialStack(item);

		throw error;
	}

	return item;
};

/** A click's item as the client reports it: its id, count and the components by type and hash, which say nothing more of it. */
const hashedStack = (reader: PacketReader): Slot => {
	if (!reader.bool()) return null;
	const item = itemName(reader.varInt());
	const count = reader.varInt();
	times(reader.varInt(), () => {
		reader.varInt();
		reader.i32();
	});
	times(reader.varInt(), () => reader.varInt());

	return { item, count };
};

const screenEvent = (id: number, reader: PacketReader, at: number): GuiEvent | undefined => {
	switch (id) {
		case Clientbound.openScreen: {
			const window = reader.varInt();
			const type = reader.varInt();

			return { kind: "open_screen", at, window, menu: `minecraft:${MENUS[type]?.[0] ?? `menu#${type}`}`, title: nbtText(reader) };
		}

		case Clientbound.containerSetContent: {
			const window = reader.varInt();
			const stateId = reader.varInt();
			const slots: Array<Slot> = [];

			try {
				times(reader.varInt(), () => slots.push(stack(reader)));

				return { kind: "container_set_content", at, window, stateId, slots, carried: stack(reader) };
			} catch (error) {
				if (!(error instanceof PartialStack)) throw error;

				return { kind: "container_set_content", at, window, stateId, slots: [...slots, error.kept] };
			}
		}

		case Clientbound.containerSetSlot: {
			const window = reader.varInt();
			const stateId = reader.varInt();
			const slot = reader.i16();

			return { kind: "container_set_slot", at, window, stateId, slot, item: readStack(reader) };
		}

		case Clientbound.setCursorItem:
			return { kind: "set_cursor_item", at, item: readStack(reader) };
		case Clientbound.containerClose:
			return { kind: "container_close", at, window: reader.varInt() };
		case Clientbound.setPlayerInventory: {
			const slot = reader.varInt();

			return { kind: "set_player_inventory", at, slot, item: readStack(reader) };
		}

		case Clientbound.setCarriedItem:
			return { kind: "set_carried_item", at, slot: reader.varInt() };
		default:
			return undefined;
	}
};

/** A single stack, its id and count kept when its components do not read. */
const readStack = (reader: PacketReader): Slot => {
	try {
		return stack(reader);
	} catch (error) {
		if (error instanceof PartialStack) return error.kept;

		throw error;
	}
};

/** Drop the stack in hand, drop one item of it, swap the hands: the `player_action` statuses kept. */
const HAND_ACTIONS = new Set([3, 4, 6]);

/** One line of `clicks.jsonl` as an event, on the replay's clock from `start`; a `player_action` that is not about the hands is left out. */
export const clickEvent = (line: { readonly time: number; readonly packet: string; readonly data: string }, start: number): GuiEvent | undefined => {
	const reader = new PacketReader(Buffer.from(line.data, "base64"));
	const at = start + line.time;
	reader.varInt();

	switch (line.packet) {
		case "window_click": {
			const window = reader.varInt();
			const stateId = reader.varInt();
			const slot = reader.i16();
			const button = reader.i8();
			const mode = reader.varInt();
			const changed = Array.from({ length: reader.varInt() }, () => ({ slot: reader.i16(), item: hashedStack(reader) }));

			return { kind: "player_container_click", at, window, stateId, slot, button, mode, changed, cursor: hashedStack(reader) };
		}

		case "close_window":
			return { kind: "player_container_close", at, window: reader.varInt() };
		case "held_item_slot":
			return { kind: "player_set_carried_item", at, slot: reader.i16() };
		case "craft_recipe_request":
			return { kind: "player_place_recipe", at, window: reader.varInt(), recipe: reader.varInt(), all: reader.bool() };
		case "enchant_item":
			return { kind: "player_container_button_click", at, window: reader.varInt(), button: reader.i8() };
		case "block_dig": {
			const status = reader.varInt();

			return HAND_ACTIONS.has(status) ? { kind: "player_action", at, status } : undefined;
		}

		default:
			return { kind: "player_other", at, packet: line.packet };
	}
};

const ClickLine = Schema.Struct({ time: Schema.Number, packet: Schema.String, data: Schema.String });

/** The `clicks.jsonl` entry of a finished `.mcpr`, if it has one. */
const clickLines = async (path: string): Promise<ReadonlyArray<typeof ClickLine.Type> | undefined> => {
	const zip = Zip.read(await readFile(path));

	if (!zip.has(CLICKS)) return undefined;

	return zip
		.file(CLICKS)
		.toString("utf8")
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => Schema.decodeUnknownSync(Schema.fromJsonString(ClickLine))(line));
};

/**
 * The GUI events of the replay at `path`, the server's from its recording and the player's from its `clicks.jsonl` when it has one, in time order. A packet that does not read
 * is left out and counted in `unread`.
 */
export const guiTimeline = async (path: string): Promise<GuiTimeline> => {
	const { connection, records } = await openReplay(path);
	const phases = new ClientboundPhases();
	const events: Array<GuiEvent> = [];
	let unread = 0;

	for await (const { time, packet } of records()) {
		const { phase, id } = phases.read(packet);

		if (phase !== "play") continue;
		const reader = new PacketReader(packet);
		reader.varInt();

		try {
			const event = screenEvent(id, reader, connection.date + time);

			if (event !== undefined) events.push(event);
		} catch {
			unread += 1;
		}
	}

	const clicks = await clickLines(path);

	const player = (clicks ?? []).flatMap((line) => {
		try {
			return Option.toArray(Option.fromUndefinedOr(clickEvent(line, connection.date)));
		} catch {
			unread += 1;

			return [];
		}
	});

	return { replay: path, start: connection.date, clicks: clicks !== undefined, unread, events: [...events, ...player].toSorted((a, b) => a.at - b.at) };
};

if (import.meta.main) {
	const command = Command.make("replay-gui", { file: Argument.String("file") }, ({ file }) =>
		Effect.gen(function* () {
			const timeline = yield* Effect.promise(() => guiTimeline(file));

			yield* Console.log(JSON.stringify(yield* Schema.encodeEffect(GuiTimeline)(timeline)));
		}),
	).pipe(Command.withDescription("Prints the GUI events of a .mcpr as JSON: the server's screen packets and, when the replay has clicks.jsonl, the player's own."));

	runTool(Command.run(command, { version: "0.0.0" }));
}
