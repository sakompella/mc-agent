import type { BridgeInput } from "../../src/bridge/port.ts";
import { FULL_HUD, initialScreen, type ScreenKind, type ScreenState, type SlotGroup, type SlotState } from "../../src/bridge/screen.ts";

export const range = (n: number, group: SlotGroup) => Array.from({ length: n }, (_, index) => ({ group, index }));

export type Place = NonNullable<SlotState["place"]>;

export type Stack = { name: string; count: number };

/** The player's own menu as the game lays it out: the result, the 2x2 grid, the armor from the head down, the inventory, the hotbar and the off hand. */
const PLAYER_MENU: readonly Place[] = [...range(1, "result"), ...range(4, "crafting"), ...range(4, "armor").reverse(), ...range(27, "inventory"), ...range(9, "hotbar"), ...range(1, "offhand")];

/** A crafting table's menu: the result, the 3x3 grid, the inventory and the hotbar. */
const TABLE_MENU: readonly Place[] = [...range(1, "result"), ...range(9, "crafting"), ...range(27, "inventory"), ...range(9, "hotbar")];

export const MENUS: Partial<Record<ScreenKind, { places: readonly Place[]; title: string; grid: number }>> = {
	inventory: { places: PLAYER_MENU, title: "Inventory", grid: 2 },
	crafting: { places: TABLE_MENU, title: "Crafting", grid: 3 },
};

export const MAX_STACK = 64;

/** The few recipes the simulator knows, each a pattern trimmed to its occupied rows and columns. */
const RECIPES: readonly { pattern: readonly (readonly (string | null)[])[]; makes: Stack }[] = [
	{ pattern: [["oak_log"]], makes: { name: "oak_planks", count: 4 } },
	{ pattern: [["oak_planks"], ["oak_planks"]], makes: { name: "stick", count: 4 } },
	{
		pattern: [
			["oak_planks", "oak_planks"],
			["oak_planks", "oak_planks"],
		],
		makes: { name: "crafting_table", count: 1 },
	},
	{
		pattern: [
			["oak_planks", "oak_planks", "oak_planks"],
			[null, "stick", null],
			[null, "stick", null],
		],
		makes: { name: "wooden_pickaxe", count: 1 },
	},
];

/** What a grid of `width` columns makes: the recipe whose pattern is the grid trimmed to its occupied rows and columns. */
export const craftedFrom = (grid: readonly (Stack | null)[], width: number): Stack | null => {
	const rows = Array.from({ length: grid.length / width }, (_, row) => grid.slice(row * width, row * width + width).map((stack) => stack?.name ?? null));
	const used = (line: readonly (string | null)[]) => line.some((name) => name !== null);
	const kept = rows.filter(used);
	const columns = Array.from({ length: width }, (_, column) => column).filter((column) => kept.some((row) => row[column] !== null));
	const pattern = JSON.stringify(kept.map((row) => columns.map((column) => row[column] ?? null)));

	return RECIPES.find((recipe) => JSON.stringify(recipe.pattern) === pattern)?.makes ?? null;
};

export const placeKey = ({ group, index }: Place): string => `${group}:${index}`;

/** A click on a menu slot, as the bridge applies it. */
type MenuClick = Extract<BridgeInput, { kind: "click" }>;

/** The slots a menu click moves stacks among: the player's own, the open menu's grid and the cursor's stack. */
export type MenuSlots = {
	carried: Stack | null;
	grid: (Stack | null)[];
	readonly screen: ScreenKind;
	stackAt: (place: Place) => Stack | null;
	put: (place: Place, stack: Stack | null) => void;
	give: (stack: Stack, order?: readonly SlotGroup[]) => void;
};

const leftClick = (slots: MenuSlots, place: Place): void => {
	const there = slots.stackAt(place);
	const carried = slots.carried;

	if (carried !== null && there !== null && carried.name === there.name) {
		const moved = Math.min(carried.count, MAX_STACK - there.count);

		slots.put(place, { name: there.name, count: there.count + moved });
		slots.carried = carried.count === moved ? null : { name: carried.name, count: carried.count - moved };
	} else {
		slots.put(place, carried);
		slots.carried = there;
	}
};

const rightClick = (slots: MenuSlots, place: Place): void => {
	const there = slots.stackAt(place);
	const carried = slots.carried;

	if (carried === null) {
		if (there === null) return;
		const half = Math.ceil(there.count / 2);

		slots.carried = { name: there.name, count: half };
		slots.put(place, there.count === half ? null : { name: there.name, count: there.count - half });
	} else if (there === null || (there.name === carried.name && there.count < MAX_STACK)) {
		slots.put(place, { name: carried.name, count: (there?.count ?? 0) + 1 });
		slots.carried = carried.count === 1 ? null : { name: carried.name, count: carried.count - 1 };
	} else if (there.name !== carried.name) leftClick(slots, place);
};

/** Shift-click: the hotbar's stack goes to the inventory, the inventory's to the hotbar, and any other to the inventory, then the hotbar. */
const quickMove = (slots: MenuSlots, place: Place): void => {
	const there = slots.stackAt(place);

	if (there === null) return;
	slots.put(place, null);
	slots.give(there, place.group === "inventory" ? ["hotbar"] : place.group === "hotbar" ? ["inventory"] : ["inventory", "hotbar"]);
};

/** Takes what the grid makes onto the cursor, or with shift into the hotbar and inventory as often as the grid allows, using one of each grid stack each time. */
const takeResult = (slots: MenuSlots, shift: boolean): void => {
	for (let made = slots.stackAt({ group: "result", index: 0 }); made !== null; made = shift ? slots.stackAt({ group: "result", index: 0 }) : null) {
		const carried = slots.carried;

		if (!shift && carried !== null && (carried.name !== made.name || carried.count + made.count > MAX_STACK)) return;

		if (shift) slots.give(made);
		else slots.carried = { name: made.name, count: (carried?.count ?? 0) + made.count };
		slots.grid = slots.grid.map((stack) => (stack === null || stack.count === 1 ? null : { name: stack.name, count: stack.count - 1 }));
	}
};

/** Clicks the open menu as the game does: a left click picks up, places, merges or swaps the whole stack, a right click picks up half or places one, shift moves the stack across, and the result slot crafts. */
export const clickMenu = (slots: MenuSlots, click: MenuClick): void => {
	const place = click.at.slot === undefined ? undefined : MENUS[slots.screen]?.places[click.at.slot];

	if (place === undefined) return;

	if (place.group === "result") takeResult(slots, click.modifier === "shift");
	else if (click.modifier === "shift") quickMove(slots, place);
	else if (click.button === "left") leftClick(slots, place);
	else rightClick(slots, place);
};

/** What the screen state shows of the player beside their slots: the HUD's health, hunger and air, and the selected hotbar slot. */
export type ShownPlayer = MenuSlots & { health: number; hunger: number; air: number | null; selected: number };

/** What the mod would report from the client: the open screen, the HUD, the hotbar, the inventory, an open menu's slots and the cursor's stack, and a clear day. No world data, and no chat: chat is not drawn. */
export const screenStateOf = (shown: ShownPlayer): ScreenState => {
	const base = initialScreen();
	const menu = MENUS[shown.screen];
	const inGame = shown.screen === "game";
	const own = (["hotbar", "inventory", "armor", "offhand"] as const).flatMap((group) => range(group === "inventory" ? 27 : group === "hotbar" ? 9 : group === "armor" ? 4 : 1, group));

	return {
		...base,
		kind: shown.screen,
		title: menu?.title ?? (shown.screen === "death" ? "You died!" : null),
		hud: { ...FULL_HUD, health: Math.max(0, shown.health), hunger: shown.hunger, air: shown.air },
		hotbar: inGame
			? {
					selected: shown.selected,
					slots: range(9, "hotbar").map((place) => {
						const stack = shown.stackAt(place);

						return stack === null ? null : { ...stack, durability: null };
					}),
				}
			: null,
		effects: inGame ? [] : null,
		inventory: own.flatMap((place) => {
			const item = shown.stackAt(place);

			return item === null ? [] : [{ ...place, item }];
		}),
		sky: inGame ? "day" : null,
		weather: inGame ? "clear" : null,
		slots: (menu?.places ?? []).map((place, slot) => {
			const item = shown.stackAt(place);

			return { slot, place, item: item?.name ?? null, count: item?.count ?? 0, tooltip: item?.name ?? null };
		}),
		carried: menu === undefined || shown.carried === null ? null : { item: shown.carried.name, count: shown.carried.count },
	};
};
