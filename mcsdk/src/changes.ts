import { hotbarCounts } from "./events.ts";
import { present } from "./present.ts";
import type * as sdk from "./public.ts";

/** What `changesBetween` compares: an observation without its pixels. */
export type Seen = Omit<sdk.Observation, "png">;

const same = <T>(a: T, b: T): boolean => JSON.stringify(a) === JSON.stringify(b);

const changeOf = <T>(from: T, to: T): sdk.Change<T> | undefined => (same(from, to) ? undefined : { from, to });

/** The change of a value that may be absent before or after, with `from` or `to` left out where it was not there. */
const presenceOf = <T>(from: T | undefined, to: T | undefined): sdk.Presence<T> | undefined => (same(from, to) ? undefined : present({ from, to }));

const shown = (screen: Seen["screen"]) => (screen === undefined ? undefined : present({ kind: screen.kind, title: screen.title }));

const slotKey = ({ group, index }: sdk.Slot): string => `${group}:${index}`;

/** The stacks that differ between two lists of slots, a slot missing from one being empty there: the later list's slots in its order, then those only the earlier one has. */
const slotChanges = (before: readonly sdk.Slot[], after: readonly sdk.Slot[]): sdk.SlotChange[] => {
	const was = new Map(before.map((slot) => [slotKey(slot), slot]));
	const is = new Map(after.map((slot) => [slotKey(slot), slot]));
	const places = [...after, ...before.filter((slot) => !is.has(slotKey(slot)))];

	return places.flatMap(({ group, index }) => {
		const change = presenceOf(was.get(`${group}:${index}`)?.item, is.get(`${group}:${index}`)?.item);

		return change === undefined ? [] : [{ group, index, ...change }];
	});
};

/** The slots holding the same item in both hotbars whose durability bar moved, a missing bar being no bar drawn. */
const durabilityChanges = (from: sdk.Hotbar, to: sdk.Hotbar): sdk.DurabilityChange[] =>
	to.slots.flatMap((now, slot) => {
		const was = from.slots[slot] ?? null;

		if (was === null || now === null || was.name !== now.name) return [];
		const change = presenceOf(was.durability, now.durability);

		return change === undefined ? [] : [{ slot, item: now.name, ...change }];
	});

/** What a player sees change from `before` to `after`; `sdk.Changed` says what each key holds when nothing changed. */
export const changesBetween = (before: Seen, after: Seen): sdk.Changed => {
	const huds = before.hud !== undefined && after.hud !== undefined ? { from: before.hud, to: after.hud } : undefined;
	const hotbars = before.hotbar !== undefined && after.hotbar !== undefined ? { from: before.hotbar, to: after.hotbar } : undefined;
	const sameScreen = before.screen?.id === after.screen?.id && same(shown(before.screen), shown(after.screen));

	const hudChange = (key: "health" | "hunger" | "armor" | "xpLevel"): sdk.Change<number> | undefined => {
		const [from, to] = [huds?.from[key], huds?.to[key]];

		return from === undefined || to === undefined ? undefined : changeOf(from, to);
	};

	return present({
		health: hudChange("health"),
		hunger: hudChange("hunger"),
		armor: hudChange("armor"),
		air: huds === undefined ? undefined : presenceOf(huds.from.air, huds.to.air),
		xpLevel: hudChange("xpLevel"),
		hotbar: hotbars === undefined ? [] : hotbarCounts(hotbars.from, hotbars.to),
		durability: hotbars === undefined ? [] : durabilityChanges(hotbars.from, hotbars.to),
		selected: hotbars === undefined ? undefined : changeOf(hotbars.from.selected, hotbars.to.selected),
		screen: sameScreen ? undefined : presenceOf(shown(before.screen), shown(after.screen)),
		slots: sameScreen ? slotChanges(before.slots, after.slots) : [],
		carried: sameScreen ? presenceOf(before.carried, after.carried) : undefined,
		inventory: before.inventory === undefined || after.inventory === undefined ? [] : slotChanges(before.inventory, after.inventory),
		crosshair: before.crosshair === undefined || after.crosshair === undefined ? undefined : changeOf(before.crosshair, after.crosshair),
	});
};
