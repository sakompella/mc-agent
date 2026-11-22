import { Match } from "effect";
import type { Html, HtmlBuilder } from "foldkit/html";
import { type GuiEvent, guiAt, HOTBAR, type Screen, type Slot } from "@lamo/tools/gui-state";
import type { GuiTimeline, Run } from "../../../wire.ts";
import { GuiPanel, type Message, type Watch } from "./main.ts";
import { clockText } from "./steps.ts";

type H = HtmlBuilder<Message>;

/** How long a clicked or changed slot stays marked. */
const MARK_MS = 1500;

const shortName = (item: string): string => item.replace(/^minecraft:/, "").replaceAll("_", " ");

const stackText = (slot: Slot): string => (slot === null ? "empty" : `${shortName(slot.item)}${slot.count > 1 ? ` ×${slot.count}` : ""}`);

/** What marks a slot: the one the player's last click was on, and those that changed, within `MARK_MS` before `at`. */
interface Marks {
	readonly clicked: number | null;
	readonly at: number;
}

/** Slots with when each last changed. */
interface Part {
	readonly slots: ReadonlyArray<Slot>;
	readonly changedAt: ReadonlyArray<number>;
}

/** A slot: its item's short name and count; `n` is its number in the window's menu. */
const slotView = (h: H, item: Slot, n: number, marks: Marks, changedAt = -Infinity, hand = false): Html =>
	h.keyed("div")(
		String(n),
		[
			h.Class(["slot", hand ? "sel" : "", marks.clicked === n ? "clicked" : "", changedAt > marks.at - MARK_MS ? "changed" : ""].filter((name) => name !== "").join(" ")),
			h.Title(`slot ${n}: ${item === null ? "empty" : `${item.item} ×${item.count}`}`),
		],
		item === null ? [] : [h.span([h.Class("nm")], [shortName(item.item)]), ...(item.count > 1 ? [h.b([], [String(item.count)])] : [])],
	);

/** Slots `from` to `to` (exclusive) of `part` in rows of `columns`, numbered in the menu from `first`. */
const gridView = (h: H, part: Part, from: number, to: number, columns: number, first: number, marks: Marks, hand: number | null = null): Html =>
	h.div(
		[h.Class("grid"), h.Style({ "--cols": String(columns) })],
		Array.from({ length: to - from }, (_, index) => slotView(h, part.slots[from + index] ?? null, first + index, marks, part.changedAt[from + index], hand === index)),
	);

const arrow = (h: H): Html => h.span([h.Class("arrow")], ["→"]);

/** The part of an open screen above the player's inventory, laid out as the game lays out its menu. */
const screenSlots = (h: H, screen: Screen, marks: Marks): Html => {
	const menu = screen.menu.replace(/^minecraft:/, "");

	return Match.value(menu).pipe(
		Match.when("crafting", () => h.div([h.Class("row")], [gridView(h, screen, 1, 10, 3, 1, marks), arrow(h), gridView(h, screen, 0, 1, 1, 0, marks)])),
		Match.when("crafter_3x3", () => h.div([h.Class("row")], [gridView(h, screen, 0, 9, 3, 0, marks), arrow(h), gridView(h, screen, 9, 10, 1, 9, marks)])),
		Match.whenOr("furnace", "smoker", "blast_furnace", () =>
			h.div(
				[h.Class("row")],
				[
					h.div([h.Class("col")], [gridView(h, screen, 0, 1, 1, 0, marks), h.span([h.Class("fire")], ["🔥"]), gridView(h, screen, 1, 2, 1, 1, marks)]),
					arrow(h),
					gridView(h, screen, 2, 3, 1, 2, marks),
				],
			),
		),
		Match.when("generic_3x3", () => gridView(h, screen, 0, 9, 3, 0, marks)),
		Match.orElse(() => gridView(h, screen, 0, screen.slots.length, Math.min(9, Math.max(1, screen.slots.length)), 0, marks)),
	);
};

/** The player's own inventory screen without its 27 and hotbar: armour from head to feet, the 2x2 crafting grid and its result, the offhand. */
const inventorySlots = (h: H, inventory: Part, marks: Marks): Html =>
	h.div(
		[h.Class("row")],
		[
			gridView(h, inventory, 5, 9, 1, 5, marks),
			h.div([h.Class("col")], [gridView(h, inventory, 45, 46, 1, 45, marks), h.span([h.Class("lbl")], ["offhand"])]),
			gridView(h, inventory, 1, 5, 2, 1, marks),
			arrow(h),
			gridView(h, inventory, 0, 1, 1, 0, marks),
		],
	);

const MODES = ["pickup", "quick move", "swap", "clone", "throw", "drag", "pickup all"];

const HAND_ACTIONS: ReadonlyMap<number, string> = new Map([
	[3, "drop the stack in hand"],
	[4, "drop an item in hand"],
	[6, "swap hands"],
]);

/** An event as a line of the log. */
export const eventText = (event: GuiEvent): string =>
	Match.value(event).pipe(
		Match.discriminatorsExhaustive("kind")({
			open_screen: ({ window, menu, title }) => `opened ${shortName(menu)} (window ${window}, ${title})`,
			container_set_content: ({ window, stateId, slots }) => `contents of window ${window}: ${slots.filter((slot) => slot !== null).length} stacks (state ${stateId})`,
			container_set_slot: ({ window, slot, item }) => `window ${window} slot ${slot} = ${stackText(item)}`,
			set_cursor_item: ({ item }) => `cursor = ${stackText(item)}`,
			container_close: ({ window }) => `server closed window ${window}`,
			set_player_inventory: ({ slot, item }) => `inventory slot ${slot} = ${stackText(item)}`,
			set_carried_item: ({ slot }) => `server: hotbar ${slot + 1}`,
			player_container_click: ({ window, slot, button, mode }) => `click window ${window} slot ${slot} button ${button} ${MODES[mode] ?? `mode ${mode}`}`,
			player_container_close: ({ window }) => `closed window ${window}`,
			player_set_carried_item: ({ slot }) => `hotbar ${slot + 1}`,
			player_place_recipe: ({ recipe, all }) => `recipe book: recipe ${recipe}${all ? ", all" : ""}`,
			player_container_button_click: ({ window, button }) => `button ${button} in window ${window}`,
			player_action: ({ status }) => HAND_ACTIONS.get(status) ?? `action ${status}`,
			player_other: ({ packet }) => packet,
		}),
	);

const marksAt = (events: ReadonlyArray<GuiEvent>, window: number, at: number): Marks => {
	const click = events.findLast((event) => event.kind === "player_container_click" && event.window === window && event.at > at - MARK_MS);

	return { clicked: click?.kind === "player_container_click" ? click.slot : null, at };
};

const screenName = (screen: Screen): string => (screen.menu === "minecraft:crafting" ? "crafting table" : shortName(screen.menu));

/** The GUI at the playhead: the open screen laid out as the game does, the player's inventory with the hotbar slot in hand, the cursor, and the last events. */
const guiStateView = (h: H, run: Run, timeline: GuiTimeline, at: number): ReadonlyArray<Html> => {
	const state = guiAt(timeline.events, at);
	const { screen } = state;
	const inventory = { slots: state.inventory, changedAt: state.inventoryChangedAt };
	const window = screen?.window ?? 0;
	const marks = marksAt(state.recent, window, at);
	const crafting = state.inventory.slice(0, 5).some((slot) => slot !== null);
	const size = screen?.slots.length ?? 0;
	const since = (time: number): string => clockText(time - run.startedAt);

	const heading =
		screen === null
			? [
					state.inventoryOpen ? "inventory screen open" : "no container open: the player's inventory (the client opens its own screen without telling the server)",
					...(crafting ? ["its 2x2 crafting grid is in use"] : []),
				].join("; ")
			: `${screenName(screen)} open since ${since(screen.openedAt)}${!timeline.clicks && screen.lastAt < at ? `; the server's last packet for it at ${since(screen.lastAt)}` : ""}`;

	const notes = timeline.clicks ? [] : ["no clicks in this replay: the server's side only. The client fills a crafting grid and closes a screen without telling the server, so neither shows here."];

	return [
		h.div(
			[h.Class("guihead")],
			[
				h.span([h.Class("tag"), h.Title("From the run's replay: the agent never saw it")], ["EVAL ONLY · GUI"]),
				h.b([], [heading]),
				...(timeline.unread > 0 ? [h.span([h.Class("faint")], [`${timeline.unread} packets did not read`])] : []),
			],
		),
		h.div([h.Class(screen === null && !state.inventoryOpen && !crafting ? "menu stale" : "menu")], [screen === null ? inventorySlots(h, inventory, marks) : screenSlots(h, screen, marks)]),
		h.div(
			[h.Class("menu player")],
			[gridView(h, inventory, 9, 36, 9, screen === null ? 9 : size, marks), gridView(h, inventory, HOTBAR, HOTBAR + 9, 9, screen === null ? HOTBAR : size + 27, marks, state.selected)],
		),
		h.div(
			[h.Class("guiside")],
			[
				h.div(
					[h.Class("cursor")],
					[h.span([h.Class("lbl")], ["cursor"]), slotView(h, state.cursor, -1, marks), h.span([h.Class("lbl")], [`hotbar ${state.selected === null ? "?" : state.selected + 1}`])],
				),
				h.ol(
					[h.Class("guilog")],
					state.recent
						.toReversed()
						.map((event, index) =>
							h.keyed("li")(`${event.at}:${index}`, [h.Class(event.kind.startsWith("player_") ? "you" : "")], [h.span([h.Class("tm")], [since(event.at)]), ` ${eventText(event)}`]),
						),
				),
				...notes.map((note) => h.keyed("p")(note, [h.Class("faint")], [note])),
			],
		),
	];
};

/** The panel under the frame while it is on. */
export const guiView = (h: H, watch: Watch): ReadonlyArray<Html> =>
	GuiPanel.match(watch.gui, {
		Off: () => [],
		Loading: () => [h.div([h.Class("gui")], [h.p([h.Class("faint")], ["Reading the replay."])])],
		Refused: ({ error }) => [h.div([h.Class("gui")], [h.p([h.Class("faint")], [`No GUI: ${error}`])])],
		Shown: ({ timeline }) => [h.div([h.Class("gui")], guiStateView(h, watch.run, timeline, watch.playhead))],
	});
