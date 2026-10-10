import type { JsonValue } from "@earendil-works/chord";
import { Result, TaggedError } from "better-result";

/**
 * What is on the player's screen at one moment, as the lamo mod reads it from the client (ADR-0001). It is a closed type: there is no
 * field for coordinates, for what is where in the world, for distances, for mob health, for the hotbar or for anything out of view,
 * and `parseScreenState` refuses a value that carries one. A model may be told only what this type can hold.
 */
export const SCREEN_KINDS = ["game", "inventory", "container", "crafting", "chat", "death", "disconnect", "menu", "other"] as const;

export type ScreenKind = (typeof SCREEN_KINDS)[number];

/** The screens in which the agent walks: the others belong to the GUI controller. */
export const isGameScreen = (kind: ScreenKind): boolean => kind === "game";

/** Slots are shown only while one of these is open. */
const SLOT_SCREENS: readonly ScreenKind[] = ["inventory", "container", "crafting"];

export type Hud = { health: number; hunger: number; armor: number; air: number | null; xpLevel: number };

/** One slot of an open inventory or container. The tooltip is what a hover would show for the item already on screen. */
export type SlotState = { slot: number; item: string | null; count: number; tooltip: string | null };

export type ScreenState = { kind: ScreenKind; title: string | null; hud: Hud; slots: readonly SlotState[]; chat: readonly string[] };

export class BadScreenState extends TaggedError("BadScreenState")<{ message: string }> {}

const MAX_SLOTS = 120;

const MAX_CHAT = 12;

const MAX_LINE = 200;

const SCREEN_KEYS = ["kind", "title", "hud", "slots", "chat"];

const HUD_KEYS = ["health", "hunger", "armor", "air", "xpLevel"];

const SLOT_KEYS = ["slot", "item", "count", "tooltip"];

type Obj = { readonly [key: string]: JsonValue };

const asObject = (value: JsonValue | undefined): Obj | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? value : null);

const strange = (obj: Obj, allowed: readonly string[]): string[] => Object.keys(obj).filter((key) => !allowed.includes(key));

const fail = (message: string): Result<never, BadScreenState> => Result.err(new BadScreenState({ message }));

const number = (value: JsonValue | undefined, low: number, high: number): number | null => (typeof value === "number" && Number.isFinite(value) && value >= low && value <= high ? value : null);

const line = (value: JsonValue | undefined): string | null => (typeof value === "string" && value.length <= MAX_LINE ? value : null);

function parseHud(raw: JsonValue | undefined): Result<Hud, BadScreenState> {
	const hud = asObject(raw);

	if (hud === null) return fail("hud must be an object");
	const extra = strange(hud, HUD_KEYS);

	if (extra.length > 0) return fail(`hud has fields a screen does not show: ${extra.join(", ")}`);
	const health = number(hud.health, 0, 40);
	const hunger = number(hud.hunger, 0, 20);
	const armor = number(hud.armor, 0, 20);
	const xp = number(hud.xpLevel, 0, 100_000);
	const air = hud.air === null ? null : number(hud.air, 0, 20);

	if (health === null || hunger === null || armor === null || xp === null || (hud.air !== null && air === null)) return fail("hud values are out of range");

	return Result.ok({ health, hunger, armor, air, xpLevel: xp });
}

function parseSlot(raw: JsonValue): Result<SlotState, BadScreenState> {
	const slot = asObject(raw);

	if (slot === null) return fail("a slot must be an object");
	const extra = strange(slot, SLOT_KEYS);

	if (extra.length > 0) return fail(`a slot has fields a screen does not show: ${extra.join(", ")}`);
	const index = number(slot.slot, 0, 999);
	const count = number(slot.count, 0, 99);
	const item = slot.item === null ? null : line(slot.item);
	const tooltip = slot.tooltip === null ? null : line(slot.tooltip);

	if (index === null || count === null || (slot.item !== null && item === null) || (slot.tooltip !== null && tooltip === null)) return fail("a slot value is out of range");

	return Result.ok({ slot: index, item, count, tooltip });
}

/** A screen state read from JSON. Any field outside the closed set is an error that names it. */
export function parseScreenState(raw: JsonValue): Result<ScreenState, BadScreenState> {
	const screen = asObject(raw);

	if (screen === null) return fail("a screen state must be an object");
	const extra = strange(screen, SCREEN_KEYS);

	if (extra.length > 0) return fail(`a screen does not show: ${extra.join(", ")}`);
	const kind = SCREEN_KINDS.find((k) => k === screen.kind);

	if (kind === undefined) return fail("unknown screen kind");
	const title = screen.title === null ? null : line(screen.title);

	if (screen.title !== null && title === null) return fail("title must be short text or null");
	const hud = parseHud(screen.hud);

	if (hud.isErr()) return hud;
	const rawSlots = Array.isArray(screen.slots) ? screen.slots : null;
	const rawChat = Array.isArray(screen.chat) ? screen.chat : null;

	if (rawSlots === null || rawChat === null || rawSlots.length > MAX_SLOTS || rawChat.length > MAX_CHAT) return fail("slots and chat must be short lists");

	if (rawSlots.length > 0 && !SLOT_SCREENS.includes(kind)) return fail("slots are shown only while an inventory or container is open");
	const slots: SlotState[] = [];

	for (const entry of rawSlots) {
		const parsed = parseSlot(entry);

		if (parsed.isErr()) return parsed;
		slots.push(parsed.value);
	}

	const chat = rawChat.map(line);
	const lines = chat.filter((l): l is string => l !== null);

	if (lines.length !== chat.length) return fail("a chat line is not short text");

	return Result.ok({ kind, title, hud: hud.value, slots, chat: lines });
}

/** The screen as text for a request: the open screen, the HUD values, slot contents while one is open and the chat on screen. No hotbar. */
export function renderScreenState(state: ScreenState): string {
	const parts = [`Screen: ${state.kind}${state.title === null ? "" : ` "${state.title}"`}.`];
	const { hud } = state;
	parts.push(`Health ${hud.health}, hunger ${hud.hunger}, armor ${hud.armor}${hud.air === null ? "" : `, air ${hud.air}`}, XP level ${hud.xpLevel}.`);

	if (state.slots.length > 0) {
		parts.push("Open slots:", ...state.slots.filter((s) => s.item !== null).map((s) => `- slot ${s.slot}: ${s.count} ${s.item}${s.tooltip === null ? "" : ` (${s.tooltip})`}`));
	}

	if (state.chat.length > 0) parts.push("Chat on screen:", ...state.chat.map((c) => `- ${c}`));

	return parts.join("\n");
}

export const initialScreen = (): ScreenState => ({ kind: "game", title: null, hud: { health: 20, hunger: 20, armor: 0, air: null, xpLevel: 0 }, slots: [], chat: [] });
