import type { JsonValue } from "@earendil-works/chord";
import { type TSchema, Type } from "@earendil-works/pi-ai";
import { Result, TaggedError } from "better-result";
import { Value } from "typebox/value";

/**
 * What is on the player's screen at one moment, as the lamo mod reads it from the client (ADR-0030). It is a closed type: there is no
 * field for coordinates, for what is where in the world, for distances, for mob health, for the hotbar or for anything out of view,
 * and `parseScreenState` refuses a value that carries one. A model may be told only what this type can hold.
 */
export const SCREEN_KINDS = ["game", "inventory", "container", "crafting", "chat", "death", "disconnect", "menu", "other"] as const;

export type ScreenKind = (typeof SCREEN_KINDS)[number];

/** The screens in which the agent walks: the others belong to the GUI controller. */
export const isGameScreen = (kind: ScreenKind): boolean => kind === "game";

/** The screens the GUI controller works: not the game world, and not death or disconnect, which hold no input for it. */
export const isGuiScreen = (kind: ScreenKind): boolean => !isGameScreen(kind) && kind !== "death" && kind !== "disconnect";

/** Slots are shown only while one of these is open. */
const SLOT_SCREENS: readonly ScreenKind[] = ["inventory", "container", "crafting"];

export type Hud = { health: number; hunger: number; armor: number; air: number | null; xpLevel: number };

/** The parts of a menu, named the same in every menu: the player's hotbar, the rest of the inventory, armor and off hand, a crafting grid, a result slot, and any other container. */
export const SLOT_GROUPS = ["hotbar", "inventory", "armor", "offhand", "crafting", "result", "container"] as const;

export type SlotGroup = (typeof SLOT_GROUPS)[number];

/**
 * One slot of an open inventory or container. `slot` is its index in the open menu; `place` is its group and its index there, null when the mod does not say.
 * The tooltip is what a hover would show for the item already on screen.
 */
export type SlotState = { slot: number; place: { group: SlotGroup; index: number } | null; item: string | null; count: number; tooltip: string | null };

/** The stack on the mouse cursor while a menu is open. */
export type CarriedStack = { item: string; count: number };

/** `hud` is null while the HUD is not shown, or when the mod does not report it. `carried` is null while nothing is carried. */
export type ScreenState = { kind: ScreenKind; title: string | null; hud: Hud | null; slots: readonly SlotState[]; carried: CarriedStack | null };

export class BadScreenState extends TaggedError("BadScreenState")<{ message: string }> {}

const Nullable = <T extends TSchema>(schema: T) => Type.Union([Type.Null(), schema]);

const Line = Type.String({ maxLength: 200 });

const HudSchema = Type.Object(
	{ health: Type.Number({ minimum: 0, maximum: 40 }), hunger: Type.Number({ minimum: 0, maximum: 20 }), armor: Type.Number({ minimum: 0, maximum: 20 }), air: Nullable(Type.Number({ minimum: 0, maximum: 20 })), xpLevel: Type.Number({ minimum: 0, maximum: 100_000 }) },
	{ additionalProperties: false },
);

const PlaceSchema = Type.Object({ group: Type.Union(SLOT_GROUPS.map((g) => Type.Literal(g))), index: Type.Integer({ minimum: 0, maximum: 999 }) }, { additionalProperties: false });

const SlotSchema = Type.Object({ slot: Type.Integer({ minimum: 0, maximum: 999 }), place: Nullable(PlaceSchema), item: Nullable(Line), count: Type.Integer({ minimum: 0, maximum: 99 }), tooltip: Nullable(Line) }, { additionalProperties: false });

const CarriedSchema = Type.Object({ item: Line, count: Type.Integer({ minimum: 1, maximum: 99 }) }, { additionalProperties: false });

/** The whole contract of a screen state. `additionalProperties: false` at every level is what keeps coordinates, world data and the hotbar out. */
const ScreenSchema = Type.Object(
	{ kind: Type.Union(SCREEN_KINDS.map((k) => Type.Literal(k))), title: Nullable(Line), hud: Nullable(HudSchema), slots: Type.Array(SlotSchema, { maxItems: 120 }), carried: Nullable(CarriedSchema) },
	{ additionalProperties: false },
);

const describeFailure = (raw: JsonValue): string => {
	const first = [...Value.Errors(ScreenSchema, raw)].find((e) => e.message !== "schema is false");

	return first === undefined ? "not a screen state" : `${first.instancePath === "" ? "the screen state" : first.instancePath}: ${first.message}`;
};

/** A screen state read from JSON. Any field outside the closed set is an error that names where. */
export function parseScreenState(raw: JsonValue): Result<ScreenState, BadScreenState> {
	if (!Value.Check(ScreenSchema, raw)) return Result.err(new BadScreenState({ message: describeFailure(raw) }));

	if ((raw.slots.length > 0 || raw.carried !== null) && !SLOT_SCREENS.includes(raw.kind)) return Result.err(new BadScreenState({ message: "slots and a carried stack are shown only while an inventory or container is open" }));

	return Result.ok(raw);
}

/** The game world always shows the HUD, so a game screen without one is a screen the mod did not report. */
const UNREPORTED = "The game does not report the screen or the HUD here, so the game world is assumed. Read open menus, health and hunger from the picture.";

/** The screen as text for a request: the open screen, the HUD values, and slot contents while one is open. No hotbar. */
export function renderScreenState(state: ScreenState): string {
	const parts = [`Screen: ${state.kind}${state.title === null ? "" : ` "${state.title}"`}.`];
	const { hud } = state;

	if (hud === null) parts.push(isGameScreen(state.kind) ? UNREPORTED : "The HUD is not shown.");
	else parts.push(`Health ${hud.health}, hunger ${hud.hunger}, armor ${hud.armor}${hud.air === null ? "" : `, air ${hud.air}`}, XP level ${hud.xpLevel}.`);

	if (state.slots.length > 0) {
		parts.push("Open slots:", ...state.slots.map((s) => `- slot ${s.slot}: ${s.item === null ? "empty" : `${s.count} ${s.item}${s.tooltip === null ? "" : ` (${s.tooltip})`}`}`));
	}

	return parts.join("\n");
}

/**
 * What the agent knows of the screen when the mod reports none: nothing. The game world is assumed, because the movement controller
 * walks only there, and the text says that menus and the HUD must be read from the picture.
 */
export const unreportedScreen = (): ScreenState => ({ kind: "game", title: null, hud: null, slots: [], carried: null });

export const FULL_HUD: Hud = { health: 20, hunger: 20, armor: 0, air: null, xpLevel: 0 };

export const initialScreen = (): ScreenState => ({ kind: "game", title: null, hud: FULL_HUD, slots: [], carried: null });
