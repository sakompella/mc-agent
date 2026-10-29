import { hotbarCounts } from "./events.ts";
import type * as sdk from "./public.ts";

/** What `changesBetween` compares: an observation without its pixels. */
export type Seen = Omit<sdk.Observation, "png">;

const HUD_KEYS = ["health", "hunger", "armor", "air", "xpLevel"] as const satisfies readonly (keyof sdk.Hud)[];

const same = <T>(a: T, b: T): boolean => JSON.stringify(a) === JSON.stringify(b);

const changeOf = <T>(from: T, to: T): sdk.Change<T> | undefined => (same(from, to) ? undefined : { from, to });

const nonEmpty = <T>(items: T[]): T[] | undefined => (items.length === 0 ? undefined : items);

const shown = (screen: Seen["screen"]) => (screen === null ? null : { kind: screen.kind, title: screen.title });

const slotKey = ({ group, index }: sdk.Slot): string => `${group}:${index}`;

/** The stacks that differ between two readings of one menu, in the order the later one lists its slots. */
const slotChanges = (before: readonly sdk.Slot[], after: readonly sdk.Slot[]): sdk.SlotChange[] => {
	const was = new Map(before.map((slot) => [slotKey(slot), slot.item]));

	return after.flatMap((slot) => {
		const from = was.get(slotKey(slot)) ?? null;

		return same(from, slot.item) ? [] : [{ group: slot.group, index: slot.index, from, to: slot.item }];
	});
};

/** What a player sees change from `before` to `after`; `sdk.Changed` says which keys are there when. */
export const changesBetween = (before: Seen, after: Seen): sdk.Changed => {
	const hud = before.hud !== null && after.hud !== null ? HUD_KEYS.map((key) => [key, changeOf(before.hud?.[key], after.hud?.[key])] as const) : [];
	const hotbars = before.hotbar !== null && after.hotbar !== null ? { from: before.hotbar, to: after.hotbar } : null;
	const sameScreen = before.screen?.id === after.screen?.id && same(shown(before.screen), shown(after.screen));

	const changed: sdk.Changed = {
		...Object.fromEntries(hud),
		hotbar: hotbars === null ? undefined : nonEmpty(hotbarCounts(hotbars.from, hotbars.to)),
		selected: hotbars === null ? undefined : changeOf(hotbars.from.selected, hotbars.to.selected),
		screen: sameScreen ? undefined : changeOf(shown(before.screen), shown(after.screen)),
		slots: sameScreen ? nonEmpty(slotChanges(before.slots, after.slots)) : undefined,
		carried: sameScreen ? changeOf(before.carried, after.carried) : undefined,
		crosshair: before.crosshair == null || after.crosshair == null ? undefined : changeOf(before.crosshair, after.crosshair),
	};

	return Object.fromEntries(Object.entries(changed).filter(([, value]) => value !== undefined));
};
