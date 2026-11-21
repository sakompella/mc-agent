import { hotbarCounts } from "./events.ts";
import type * as sdk from "./public.ts";

/** What `changesBetween` compares: an observation without its pixels. */
export type Seen = Omit<sdk.Observation, "png">;

const HUD_KEYS = ["health", "hunger", "armor", "air", "xpLevel"] as const satisfies readonly (keyof sdk.Hud)[];

const same = <T>(a: T, b: T): boolean => JSON.stringify(a) === JSON.stringify(b);

const changeOf = <T>(from: T, to: T): sdk.Change<T> | undefined => (same(from, to) ? undefined : { from, to });

const shown = (screen: Seen["screen"]) => (screen === null ? null : { kind: screen.kind, title: screen.title });

const slotKey = ({ group, index }: sdk.Slot): string => `${group}:${index}`;

/** The stacks that differ between two lists of slots, a slot missing from one being empty there: the later list's slots in its order, then those only the earlier one has. */
const slotChanges = (before: readonly sdk.Slot[], after: readonly sdk.Slot[]): sdk.SlotChange[] => {
	const was = new Map(before.map((slot) => [slotKey(slot), slot]));
	const is = new Map(after.map((slot) => [slotKey(slot), slot]));
	const places = [...after, ...before.filter((slot) => !is.has(slotKey(slot)))];

	return places.flatMap(({ group, index }) => {
		const from = was.get(`${group}:${index}`)?.item ?? null;
		const to = is.get(`${group}:${index}`)?.item ?? null;

		return same(from, to) ? [] : [{ group, index, from, to }];
	});
};

/** The slots holding the same item in both hotbars whose durability bar moved, null where no bar is drawn. */
const durabilityChanges = (from: sdk.Hotbar, to: sdk.Hotbar): sdk.DurabilityChange[] =>
	to.slots.flatMap((now, slot) => {
		const was = from.slots[slot] ?? null;

		if (was === null || now === null || was.name !== now.name) return [];
		const change = changeOf(was.durability ?? null, now.durability ?? null);

		return change === undefined ? [] : [{ slot, item: now.name, ...change }];
	});

/** What a player sees change from `before` to `after`; `sdk.Changed` says what each key holds when nothing changed. */
export const changesBetween = (before: Seen, after: Seen): sdk.Changed => {
	const huds = before.hud !== null && after.hud !== null ? { from: before.hud, to: after.hud } : null;
	const hotbars = before.hotbar !== null && after.hotbar !== null ? { from: before.hotbar, to: after.hotbar } : null;
	const sameScreen = before.screen?.id === after.screen?.id && same(shown(before.screen), shown(after.screen));
	const hudChange = <K extends (typeof HUD_KEYS)[number]>(key: K): sdk.Change<sdk.Hud[K]> | null => (huds === null ? null : (changeOf(huds.from[key], huds.to[key]) ?? null));

	return {
		health: hudChange("health"),
		hunger: hudChange("hunger"),
		armor: hudChange("armor"),
		air: hudChange("air"),
		xpLevel: hudChange("xpLevel"),
		hotbar: hotbars === null ? [] : hotbarCounts(hotbars.from, hotbars.to),
		durability: hotbars === null ? [] : durabilityChanges(hotbars.from, hotbars.to),
		selected: hotbars === null ? null : (changeOf(hotbars.from.selected, hotbars.to.selected) ?? null),
		screen: sameScreen ? null : (changeOf(shown(before.screen), shown(after.screen)) ?? null),
		slots: sameScreen ? slotChanges(before.slots, after.slots) : [],
		carried: sameScreen ? (changeOf(before.carried, after.carried) ?? null) : null,
		inventory: before.inventory === null || after.inventory === null ? [] : slotChanges(before.inventory, after.inventory),
		crosshair: before.crosshair == null || after.crosshair == null ? null : (changeOf(before.crosshair, after.crosshair) ?? null),
	};
};
