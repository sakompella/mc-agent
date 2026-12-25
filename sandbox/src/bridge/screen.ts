import type { JsonValue } from "@earendil-works/chord";
import { type TSchema, Type } from "@earendil-works/pi-ai";
import { Result, TaggedError } from "better-result";
import { Value } from "typebox/value";
import { present } from "../../../mcsdk/src/present.ts";
import type * as sdk from "../../../mcsdk/src/public.ts";

/**
 * What is on the player's screen at one moment, as the lamo mod reads it from the client (ADR-0030). It is a closed type: there is no
 * field for coordinates, for what is where in the world, for distances, for mob health or for anything out of view (the inventory is in it because its screen shows it at any moment),
 * and `parseScreenState` refuses a value that carries one. A model may be told only what this type can hold.
 */
const SCREEN_KINDS = ["game", "inventory", "container", "crafting", "chat", "death", "disconnect", "menu", "other"] as const;

export type ScreenKind = (typeof SCREEN_KINDS)[number];

/** Slots are shown only while one of these is open. */
const SLOT_SCREENS: readonly ScreenKind[] = ["inventory", "container", "crafting"];

export type Hud = { health: number; hunger: number | null; armor: number; air: number | null; xpLevel: number };

/** A hotbar stack as the mod reports it: `durability` is null while the item's bar is not drawn. */
export type HotbarStack = sdk.Stack & { durability: number | null };

export type Hotbar = { slots: readonly (HotbarStack | null)[]; selected: number };

/** The parts of a menu, named the same in every menu: the player's hotbar, the rest of the inventory, armor and off hand, a crafting grid, a result slot, and any other container. */
export const SLOT_GROUPS = ["hotbar", "inventory", "armor", "offhand", "crafting", "result", "container"] as const;

export type SlotGroup = (typeof SLOT_GROUPS)[number];

/**
 * One slot of an open inventory or container. `slot` is its index in the open menu; `place` is its group and its index there, null when the mod does not say.
 * The tooltip is what a hover would show for the item already on screen.
 */
export type SlotState = { slot: number; place: { group: SlotGroup; index: number } | null; item: string | null; count: number; tooltip: string | null };

/** The stack on the mouse cursor while a menu is open. */
type CarriedStack = { item: string; count: number };

/**
 * `hud` and `hotbar` are null while they are not shown, or when the mod does not report them. `carried` is null while nothing is carried.
 * `effects`, the status effects drawn, `inventory`, the player's own occupied slots as the inventory screen (key E) shows them at any moment, and
 * `sky` and `weather`, what the sky shows, are null where they are not shown and from a mod older than them.
 */
export type ScreenState = {
	kind: ScreenKind;
	title: string | null;
	hud: Hud | null;
	hotbar: Hotbar | null;
	slots: readonly SlotState[];
	carried: CarriedStack | null;
	effects: readonly sdk.Effect[] | null;
	inventory: readonly sdk.Slot[] | null;
	sky: sdk.SkyTime | null;
	weather: sdk.Weather | null;
};

export class BadScreenState extends TaggedError("BadScreenState")<{ message: string }> {}

const Nullable = <T extends TSchema>(schema: T) => Type.Union([Type.Null(), schema]);

const Line = Type.String({ maxLength: 200 });

const HudSchema = Type.Object(
	{
		health: Type.Number({ minimum: 0, maximum: 40 }),
		hunger: Nullable(Type.Number({ minimum: 0, maximum: 20 })),
		armor: Type.Number({ minimum: 0, maximum: 20 }),
		air: Nullable(Type.Number({ minimum: 0, maximum: 20 })),
		xpLevel: Type.Number({ minimum: 0, maximum: 100_000 }),
	},
	{ additionalProperties: false },
);

const PlaceSchema = Type.Object({ group: Type.Union(SLOT_GROUPS.map((g) => Type.Literal(g))), index: Type.Integer({ minimum: 0, maximum: 999 }) }, { additionalProperties: false });

const SlotSchema = Type.Object(
	{ slot: Type.Integer({ minimum: 0, maximum: 999 }), place: Nullable(PlaceSchema), item: Nullable(Line), count: Type.Integer({ minimum: 0, maximum: 99 }), tooltip: Nullable(Line) },
	{ additionalProperties: false },
);

const HotbarStackSchema = Type.Object({ name: Line, count: Type.Integer({ minimum: 1, maximum: 99 }), durability: Nullable(Type.Number({ minimum: 0, maximum: 1 })) }, { additionalProperties: false });

const HotbarSchema = Type.Object({ slots: Type.Array(Nullable(HotbarStackSchema), { minItems: 9, maxItems: 9 }), selected: Type.Integer({ minimum: 0, maximum: 8 }) }, { additionalProperties: false });

const CarriedSchema = Type.Object({ item: Line, count: Type.Integer({ minimum: 1, maximum: 99 }) }, { additionalProperties: false });

const EffectSchema = Type.Object({ name: Line, level: Type.Integer({ minimum: 1, maximum: 256 }) }, { additionalProperties: false });

const InventorySlotSchema = Type.Object(
	{
		group: Type.Union((["hotbar", "inventory", "armor", "offhand"] as const).map((g) => Type.Literal(g))),
		index: Type.Integer({ minimum: 0, maximum: 26 }),
		item: Type.Object({ name: Line, count: Type.Integer({ minimum: 1, maximum: 99 }) }, { additionalProperties: false }),
	},
	{ additionalProperties: false },
);

/** The whole contract of a screen state. `additionalProperties: false` at every level is what keeps coordinates, world data and the rest of the inventory out. */
const ScreenSchema = Type.Object(
	{
		kind: Type.Union(SCREEN_KINDS.map((k) => Type.Literal(k))),
		title: Nullable(Line),
		hud: Nullable(HudSchema),
		hotbar: Nullable(HotbarSchema),
		slots: Type.Array(SlotSchema, { maxItems: 120 }),
		carried: Nullable(CarriedSchema),
		effects: Nullable(Type.Array(EffectSchema, { maxItems: 64 })),
		inventory: Nullable(Type.Array(InventorySlotSchema, { maxItems: 41 })),
		sky: Nullable(Type.Union((["day", "dusk", "night", "dawn"] as const).map((t) => Type.Literal(t)))),
		weather: Nullable(Type.Union((["clear", "rain", "thunder"] as const).map((t) => Type.Literal(t)))),
	},
	{ additionalProperties: false },
);

/** The hotbar is drawn only with the game world or chat in front. */
const HOTBAR_SCREENS: readonly ScreenKind[] = ["game", "chat"];

const describeFailure = (raw: JsonValue): string => {
	const first = [...Value.Errors(ScreenSchema, raw)].find((e) => e.message !== "schema is false");

	return first === undefined ? "not a screen state" : `${first.instancePath === "" ? "the screen state" : first.instancePath}: ${first.message}`;
};

/** A screen state read from JSON. Any field outside the closed set is an error that names where. */
export function parseScreenState(raw: JsonValue): Result<ScreenState, BadScreenState> {
	if (!Value.Check(ScreenSchema, raw)) return Result.err(new BadScreenState({ message: describeFailure(raw) }));

	if ((raw.slots.length > 0 || raw.carried !== null) && !SLOT_SCREENS.includes(raw.kind))
		return Result.err(new BadScreenState({ message: "slots and a carried stack are shown only while an inventory or container is open" }));

	if (raw.hotbar !== null && !HOTBAR_SCREENS.includes(raw.kind)) return Result.err(new BadScreenState({ message: "the hotbar is shown only in the game world and in chat" }));

	return Result.ok(raw);
}

/** `hud` as the agent sees it: `hunger` and `air` are absent where the mod gave none. */
export const shownHud = (hud: Hud | null): sdk.Hud | undefined => {
	if (hud === null) return undefined;

	return present({ health: hud.health, hunger: hud.hunger ?? undefined, armor: hud.armor, air: hud.air ?? undefined, xpLevel: hud.xpLevel });
};

/** `hotbar` as the agent sees it: a stack's `durability` is absent where no bar is drawn. */
export const shownHotbar = (hotbar: Hotbar | null): sdk.Hotbar | undefined =>
	hotbar === null
		? undefined
		: { selected: hotbar.selected, slots: hotbar.slots.map((stack) => (stack === null ? null : present({ name: stack.name, count: stack.count, durability: stack.durability ?? undefined }))) };

export const FULL_HUD: Hud = { health: 20, hunger: 20, armor: 0, air: null, xpLevel: 0 };

export const initialScreen = (): ScreenState => ({ kind: "game", title: null, hud: FULL_HUD, hotbar: null, slots: [], carried: null, effects: null, inventory: null, sky: null, weather: null });
