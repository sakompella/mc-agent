import type { Drive } from "./steps.ts";
import type { Observation } from "./public.ts";

/** The attack cooldown of a hand with no weapon or tool, in milliseconds: attack speed 4, five ticks. */
const HAND_MS = 250;

/** The attack cooldown at 20 ticks a second of the weapons and tools whose attack speed is not the hand's, by item id or by the suffix of a tool kind; a hoe's depends on its material. */
const COOLDOWN_MS = new Map(
	Object.entries({
		sword: 625,
		pickaxe: 833,
		shovel: 1000,
		wooden_axe: 1250,
		stone_axe: 1250,
		iron_axe: 1111,
		axe: 1000,
		wooden_hoe: 1000,
		golden_hoe: 1000,
		stone_hoe: 500,
		iron_hoe: 333,
		hoe: 250,
		trident: 909,
		mace: 1667,
	}),
);

/** How much later than the cooldown a click goes, for the input's way to the client: a click before the cooldown ends deals less damage. */
const MARGIN_MS = 50;

/** The attack cooldown of the item `name` held in the main hand, the hand's when it holds none or one that is no weapon or tool. */
export const cooldownMs = (name: string | undefined): number => {
	if (name === undefined) return HAND_MS;
	const kind = name.slice(name.lastIndexOf("_") + 1);

	return COOLDOWN_MS.get(name) ?? COOLDOWN_MS.get(kind) ?? HAND_MS;
};

/**
 * How `hold("attack")` attacks from `before`: with the crosshair on an entity in view (its name is the kind of an entity the frame shows), clicks at the held item's attack
 * cooldown, as the game hits a mob once per click and not again while attack stays down; otherwise it holds attack, which mines a block.
 */
export const attackDrive = (before: Observation): Drive => {
	const target = before.crosshair;
	const onEntity = target?.kind === "target" && (before.entities ?? []).some((entity) => entity.kind === target.name);
	const hotbar = before.hotbar;

	return onEntity ? { button: "attack", clickEveryMs: cooldownMs(hotbar?.slots[hotbar.selected]?.name) + MARGIN_MS } : { button: "attack" };
};
