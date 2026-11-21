import { describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import type { Changed, Crosshair, Hotbar, HotbarStack, Hud, Slot, Stack } from "../../mcsdk/src/public.ts";
import { changesBetween, type Seen } from "../../mcsdk/src/changes.ts";

const HUD_KEYS = ["health", "hunger", "armor", "air", "xpLevel"] as const;

const SCREENS: readonly NonNullable<Seen["screen"]>[] = [
	{ id: 1, kind: "game", title: null },
	{ id: 2, kind: "inventory", title: "Inventory" },
	{ id: 3, kind: "container", title: "Chest" },
];

const MENU_PLACES: readonly Pick<Slot, "group" | "index">[] = [
	{ group: "hotbar", index: 0 },
	{ group: "hotbar", index: 1 },
	{ group: "inventory", index: 0 },
	{ group: "container", index: 0 },
];

const small = gs.integers({ minValue: 0, maxValue: 2 });

const stack: gs.Generator<Stack> = gs.record({ name: gs.sampledFrom(["oak_log", "iron_ore", "cobblestone"]), count: gs.integers({ minValue: 1, maxValue: 3 }) });

const hud: gs.Generator<Hud> = gs.record({ health: small, hunger: small, armor: small, air: gs.optional(small), xpLevel: small });

/** A hotbar stack, with a durability bar drawn or not. */
const hotbarStack: gs.Generator<HotbarStack> = gs.composite((tc) => {
	const durability = tc.draw(gs.optional(gs.sampledFrom([0.5, 1])));

	return { ...tc.draw(stack), durability };
});

const hotbar: gs.Generator<Hotbar> = gs.record({ slots: gs.arrays(gs.optional(hotbarStack), { minSize: 9, maxSize: 9 }), selected: small });

const crosshair: gs.Generator<Crosshair> = gs.oneOf<Crosshair>(
	gs.just({ kind: "nothing" }),
	gs.record({ kind: gs.just("target" as const), name: gs.sampledFrom(["iron_ore", "stone"]), blocks: gs.optional(small), inReach: gs.optional(gs.booleans()) }),
);

/** The player's own slots as `Observation.inventory` lists them: only the occupied ones. */
const inventory = gs.composite((tc): Slot[] =>
	MENU_PLACES.filter((place) => place.group !== "container").flatMap((place) => {
		const item = tc.draw(gs.optional(stack));

		return item === null ? [] : [{ ...place, item }];
	}),
);

/** A frame's state, drawn from small pools so that two draws often agree on a part. */
const seen = gs.composite((tc): Seen => {
	const screen = tc.draw(gs.optional(gs.sampledFrom(SCREENS)));
	const menu = screen !== null && screen.kind !== "game";

	return {
		frame: "boot:1",
		width: 854,
		height: 480,
		capturedAt: "2026-10-29T00:00:00.000Z",
		screen,
		hud: tc.draw(gs.optional(hud)),
		hotbar: menu ? null : tc.draw(gs.optional(hotbar)),
		slots: menu ? MENU_PLACES.map((place) => ({ ...place, item: tc.draw(gs.optional(stack)) })) : [],
		carried: menu ? tc.draw(gs.optional(stack)) : null,
		camera: null,
		inBlock: null,
		coordinates: null,
		effects: null,
		inventory: tc.draw(gs.optional(inventory)),
		sky: null,
		weather: null,
		heightGrid: null,
		crosshair: tc.draw(gs.optional(crosshair)),
		entities: null,
		visibleSurfaces: null,
		screenCues: null,
		subtitles: null,
	};
});

/** Slots of a hotbar after the counts of `changed`: an item that went to 0 leaves its slot, one that went above it fills its slot. */
const replayHotbar = (slots: Hotbar["slots"], counts: NonNullable<Changed["hotbar"]>): (Stack | null)[] => {
	const next = slots.map((slot) => (slot === null ? null : { name: slot.name, count: slot.count }));

	for (const count of counts) if (count.to === 0 && next[count.slot]?.name === count.item) next[count.slot] = null;

	for (const count of counts) if (count.to > 0) next[count.slot] = { name: count.item, count: count.to };

	return next;
};

const replaySlots = (slots: readonly Slot[], changes: NonNullable<Changed["slots"]>): Slot[] =>
	slots.map((slot) => {
		const change = changes.find((c) => c.group === slot.group && c.index === slot.index);

		return change === undefined ? slot : { ...slot, item: change.to };
	});

/** An inventory as a map from `group:index` to its stack, after `changes`: a slot that became empty leaves it. */
const replayInventory = (slots: readonly Slot[], changes: NonNullable<Changed["inventory"]>): Map<string, Stack | null> => {
	const next = new Map(slots.map((slot) => [`${slot.group}:${slot.index}`, slot.item]));

	for (const change of changes)
		if (change.to === null) next.delete(`${change.group}:${change.index}`);
		else next.set(`${change.group}:${change.index}`, change.to);

	return next;
};

const shown = (screen: Seen["screen"]) => (screen === null ? null : { kind: screen.kind, title: screen.title });

const NOTHING: Changed = {
	health: null,
	hunger: null,
	armor: null,
	air: null,
	xpLevel: null,
	hotbar: [],
	durability: [],
	selected: null,
	screen: null,
	slots: [],
	carried: null,
	inventory: [],
	crosshair: null,
};

describe("what an action changed", () => {
	test("a state compared with itself changed nothing", () => {
		hegel.test((tc) => {
			const state = tc.draw(seen);

			expect(changesBetween(state, structuredClone(state))).toEqual(NOTHING);
		});
	});

	test("replaying the changes on the state before gives the state after, for every part both show, and every change is a real one", () => {
		hegel.test((tc) => {
			const before = tc.draw(seen);
			const after = tc.draw(seen);
			const changed = changesBetween(before, after);

			expect(Object.keys(changed).toSorted()).toEqual(Object.keys(NOTHING).toSorted());

			for (const change of Object.values(changed)) if (change !== null && "from" in change) expect(change.from).not.toEqual(change.to);

			if (before.hud !== null && after.hud !== null) {
				const replayed = { ...before.hud, ...Object.fromEntries(HUD_KEYS.flatMap((key) => (changed[key] === null ? [] : [[key, changed[key].to]]))) };

				expect(replayed).toEqual(after.hud);
			} else expect(HUD_KEYS.filter((key) => changed[key] !== null)).toEqual([]);

			if (before.hotbar !== null && after.hotbar !== null) {
				expect(replayHotbar(before.hotbar.slots, changed.hotbar)).toEqual(after.hotbar.slots.map((slot) => (slot === null ? null : { name: slot.name, count: slot.count })));
				expect(changed.selected?.to ?? before.hotbar.selected).toBe(after.hotbar.selected);

				for (const [slot, now] of after.hotbar.slots.entries()) {
					const was = before.hotbar.slots[slot] ?? null;
					const change = changed.durability.find((c) => c.slot === slot);

					if (was === null || now === null || was.name !== now.name) expect(change).toBeUndefined();
					else expect(change === undefined ? (was.durability ?? null) : change.to).toBe(now.durability ?? null);
				}
			} else expect([changed.hotbar, changed.durability, changed.selected]).toEqual([[], [], null]);

			const sameScreen = before.screen?.id === after.screen?.id && Bun.deepEquals(shown(before.screen), shown(after.screen));

			if (sameScreen) {
				expect(changed.screen).toBeNull();
				expect(replaySlots(before.slots, changed.slots)).toEqual(after.slots);
				expect(changed.carried === null ? before.carried : changed.carried.to).toEqual(after.carried);
			} else {
				expect([changed.slots, changed.carried]).toEqual([[], null]);
				const from = shown(before.screen);
				const to = shown(after.screen);

				expect(changed.screen).toEqual(Bun.deepEquals(from, to) ? null : { from, to });
			}

			if (before.inventory !== null && after.inventory !== null) expect(replayInventory(before.inventory, changed.inventory)).toEqual(replayInventory(after.inventory, []));
			else expect(changed.inventory).toEqual([]);

			if (before.crosshair != null && after.crosshair != null) expect(changed.crosshair?.to ?? before.crosshair).toEqual(after.crosshair);
			else expect(changed.crosshair).toBeNull();
		});
	});
});
