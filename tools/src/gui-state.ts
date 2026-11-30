import { Match, Schema } from "effect";

/**
 * The recording player's GUI as a replay shows it (`replay-gui.ts` decodes it): the server's packets that change what a screen holds, and, when the replay has the
 * player's own clicks (`clicks.jsonl`), those. `at` is milliseconds since the epoch. Item ids are the game's (`minecraft:oak_planks`).
 */

const Ms = Schema.Number;

export const Stack = Schema.Struct({ item: Schema.String, count: Schema.Int });

export type Stack = typeof Stack.Type;

/** An empty slot is null. */
export const Slot = Schema.NullOr(Stack);

export type Slot = typeof Slot.Type;

/** A slot the player's click says changed, and what it holds after the click. */
export const ChangedSlot = Schema.Struct({ slot: Schema.Int, item: Slot });

export const GuiEvent = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("open_screen"), at: Ms, window: Schema.Int, menu: Schema.String, title: Schema.String }),
	/** `slots` stops early when a slot's item has data the decoder does not read; the slots after it are not known. */
	Schema.Struct({ kind: Schema.Literal("container_set_content"), at: Ms, window: Schema.Int, stateId: Schema.Int, slots: Schema.Array(Slot), carried: Schema.optionalKey(Slot) }),
	Schema.Struct({ kind: Schema.Literal("container_set_slot"), at: Ms, window: Schema.Int, stateId: Schema.Int, slot: Schema.Int, item: Slot }),
	Schema.Struct({ kind: Schema.Literal("set_cursor_item"), at: Ms, item: Slot }),
	Schema.Struct({ kind: Schema.Literal("container_close"), at: Ms, window: Schema.Int }),
	/** `slot` is the player inventory's index: 0 to 8 the hotbar, 9 to 35 the rest, 36 to 39 feet, legs, chest and head, 40 the offhand. */
	Schema.Struct({ kind: Schema.Literal("set_player_inventory"), at: Ms, slot: Schema.Int, item: Slot }),
	Schema.Struct({ kind: Schema.Literal("set_carried_item"), at: Ms, slot: Schema.Int }),
	/** The player's own packets, from the replay's `clicks.jsonl`. A click's `changed` and `cursor` are what the client says the slots hold after it. */
	Schema.Struct({
		kind: Schema.Literal("player_container_click"),
		at: Ms,
		window: Schema.Int,
		stateId: Schema.Int,
		slot: Schema.Int,
		button: Schema.Int,
		mode: Schema.Int,
		changed: Schema.Array(ChangedSlot),
		cursor: Slot,
	}),
	Schema.Struct({ kind: Schema.Literal("player_container_close"), at: Ms, window: Schema.Int }),
	Schema.Struct({ kind: Schema.Literal("player_set_carried_item"), at: Ms, slot: Schema.Int }),
	Schema.Struct({ kind: Schema.Literal("player_place_recipe"), at: Ms, window: Schema.Int, recipe: Schema.Int, all: Schema.Boolean }),
	Schema.Struct({ kind: Schema.Literal("player_container_button_click"), at: Ms, window: Schema.Int, button: Schema.Int }),
	/** `status` 3 drops the stack in hand, 4 one item of it, 6 swaps the hands. */
	Schema.Struct({ kind: Schema.Literal("player_action"), at: Ms, status: Schema.Int }),
	/** Any other packet of the player's, by its minecraft-data name. */
	Schema.Struct({ kind: Schema.Literal("player_other"), at: Ms, packet: Schema.String }),
]);

export type GuiEvent = typeof GuiEvent.Type;

/** A replay's GUI events in time order; `clicks` says whether it has the player's own packets, `unread` counts the GUI packets that did not read and are left out. */
export const GuiTimeline = Schema.Struct({ start: Ms, clicks: Schema.Boolean, unread: Schema.Int, events: Schema.Array(GuiEvent) });

export type GuiTimeline = typeof GuiTimeline.Type;

/** The menu types of 1.21.11 by protocol id (the `minecraft:menu` registry), with how many slots each has before the player's 36. */
export const MENUS: ReadonlyArray<readonly [name: string, size: number]> = [
	["generic_9x1", 9],
	["generic_9x2", 18],
	["generic_9x3", 27],
	["generic_9x4", 36],
	["generic_9x5", 45],
	["generic_9x6", 54],
	["generic_3x3", 9],
	["crafter_3x3", 10],
	["anvil", 3],
	["beacon", 1],
	["blast_furnace", 3],
	["brewing_stand", 5],
	["crafting", 10],
	["enchantment", 2],
	["furnace", 3],
	["grindstone", 3],
	["hopper", 5],
	["lectern", 1],
	["loom", 4],
	["merchant", 3],
	["shulker_box", 27],
	["smithing", 4],
	["smoker", 3],
	["cartography_table", 3],
	["stonecutter", 2],
];

const SIZES: ReadonlyMap<string, number> = new Map(MENUS.map(([name, size]) => [`minecraft:${name}`, size]));

/** The player inventory's menu: 0 the crafting result, 1 to 4 the 2x2 grid, 5 to 8 head to feet, 9 to 35 the rest, 36 to 44 the hotbar, 45 the offhand. */
export const INVENTORY_SLOTS = 46;

export const HOTBAR = 36;

const OFFHAND = 45;

/**
 * A screen the server opened: its slots before the player's inventory part, which is kept in `GuiState.inventory`; when it opened, and the time of the last packet about it
 * (the client closes a screen without telling the server, so a replay without the player's clicks does not know when it closed).
 */
export interface Screen {
	readonly window: number;
	readonly menu: string;
	readonly title: string;
	readonly slots: ReadonlyArray<Slot>;
	/** When each slot last changed, slot by slot; -Infinity for one that never did. */
	readonly changedAt: ReadonlyArray<number>;
	readonly openedAt: number;
	readonly lastAt: number;
}

/**
 * The GUI at a time. `screen` is the container the server opened, if one is open; `inventoryOpen` says the player's own inventory screen was open, which only its clicks show
 * (the client opens it without telling the server). `selected` is the hotbar slot in hand, 0 to 8, null before any packet named it. `recent` holds the events up to the time,
 * newest last, at most `RECENT`.
 */
export interface GuiState {
	readonly inventory: ReadonlyArray<Slot>;
	readonly inventoryChangedAt: ReadonlyArray<number>;
	readonly screen: Screen | null;
	readonly inventoryOpen: boolean;
	readonly cursor: Slot;
	readonly selected: number | null;
	readonly recent: ReadonlyArray<GuiEvent>;
}

export const RECENT = 12;

const inventoryIndex = (slot: number): number | undefined => {
	if (slot >= 0 && slot < 9) return HOTBAR + slot;

	if (slot < 36) return slot;

	if (slot < 40) return 8 - (slot - 36);

	return slot === 40 ? OFFHAND : undefined;
};

interface OpenScreen {
	window: number;
	menu: string;
	title: string;
	slots: Array<Slot>;
	changedAt: Array<number>;
	openedAt: number;
	lastAt: number;
}

/** The GUI while `guiAt` folds events into it. */
interface Fold {
	readonly inventory: Array<Slot>;
	readonly inventoryChangedAt: Array<number>;
	screen: OpenScreen | null;
	inventoryOpen: boolean;
	cursor: Slot;
	selected: number | null;
}

const set = (slots: Array<Slot>, changedAt: Array<number>, index: number, item: Slot, at: number): void => {
	const was = slots[index] ?? null;

	if (was?.item !== item?.item || was?.count !== item?.count) changedAt[index] = at;
	slots[index] = item;
};

/** Puts `item` in `slot` of `window`: the open screen's own slots, its player part mirrored into the inventory, or the inventory itself. */
const put = (fold: Fold, window: number, slot: number, item: Slot, at: number): void => {
	const { screen } = fold;

	if (window === 0) {
		if (slot >= 0 && slot < INVENTORY_SLOTS) set(fold.inventory, fold.inventoryChangedAt, slot, item, at);
	} else if (screen !== null && window === screen.window) {
		if (slot >= 0 && slot < screen.slots.length) set(screen.slots, screen.changedAt, slot, item, at);
		else if (slot >= screen.slots.length && slot < screen.slots.length + 36) set(fold.inventory, fold.inventoryChangedAt, 9 + slot - screen.slots.length, item, at);
	}
};

const close = (fold: Fold, window: number): void => {
	if (window === 0) fold.inventoryOpen = false;
	else if (fold.screen?.window === window) fold.screen = null;
};

const ignore = () => (): void => {};

/** What each event does to the GUI. */
const apply = Match.type<GuiEvent>().pipe(
	Match.discriminatorsExhaustive("kind")({
		open_screen: (event) => (fold: Fold) => {
			const size = SIZES.get(event.menu) ?? 0;

			fold.screen = {
				window: event.window,
				menu: event.menu,
				title: event.title,
				slots: Array.from({ length: size }, () => null),
				changedAt: Array.from({ length: size }, () => -Infinity),
				openedAt: event.at,
				lastAt: event.at,
			};
			fold.inventoryOpen = false;
		},
		container_set_content: (event) => (fold: Fold) => {
			const { screen } = fold;

			if (screen !== null && event.window === screen.window && event.slots.length >= 36 && SIZES.get(screen.menu) === undefined) {
				screen.slots = Array.from({ length: event.slots.length - 36 }, () => null);
				screen.changedAt = screen.slots.map(() => -Infinity);
			}

			for (const [slot, item] of event.slots.entries()) put(fold, event.window, slot, item, event.at);

			if (event.carried !== undefined) fold.cursor = event.carried;
		},
		container_set_slot: (event) => (fold: Fold) => put(fold, event.window, event.slot, event.item, event.at),
		set_cursor_item: (event) => (fold: Fold) => {
			fold.cursor = event.item;
		},
		container_close: (event) => (fold: Fold) => close(fold, event.window),
		player_container_close: (event) => (fold: Fold) => close(fold, event.window),
		set_player_inventory: (event) => (fold: Fold) => {
			const index = inventoryIndex(event.slot);

			if (index !== undefined) set(fold.inventory, fold.inventoryChangedAt, index, event.item, event.at);
		},
		set_carried_item: (event) => (fold: Fold) => {
			fold.selected = event.slot;
		},
		player_set_carried_item: (event) => (fold: Fold) => {
			fold.selected = event.slot;
		},
		player_container_click: (event) => (fold: Fold) => {
			if (event.window === 0 && fold.screen === null) fold.inventoryOpen = true;

			for (const changed of event.changed) put(fold, event.window, changed.slot, changed.item, event.at);

			fold.cursor = event.cursor;
		},
		player_place_recipe: ignore,
		player_container_button_click: ignore,
		player_action: ignore,
		player_other: ignore,
	}),
);

/** Folds the events at or before `at` into the GUI then. */
export const guiAt = (events: ReadonlyArray<GuiEvent>, at: number): GuiState => {
	const fold: Fold = {
		inventory: Array.from({ length: INVENTORY_SLOTS }, () => null),
		inventoryChangedAt: Array.from({ length: INVENTORY_SLOTS }, () => -Infinity),
		screen: null,
		inventoryOpen: false,
		cursor: null,
		selected: null,
	};

	let last = 0;

	for (const event of events) {
		if (event.at > at) break;
		last += 1;

		if (fold.screen !== null && "window" in event && event.window === fold.screen.window) fold.screen.lastAt = event.at;

		apply(event)(fold);
	}

	const { inventory, inventoryChangedAt, screen, inventoryOpen, cursor, selected } = fold;
	const shown: Screen | null = screen === null ? null : { ...screen, slots: [...screen.slots], changedAt: [...screen.changedAt] };

	return { inventory, inventoryChangedAt, screen: shown, inventoryOpen, cursor, selected, recent: events.slice(Math.max(0, last - RECENT), last) };
};
