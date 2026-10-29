import type { JsonValue } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { Result } from "better-result";
import { Value } from "typebox/value";
import { BadScreenState, type HotbarStack, type Hud, parseScreenState, SLOT_GROUPS, type ScreenKind, type ScreenState } from "./screen.ts";

/**
 * The body of the mod's `GET /screen` (mod/README.md, "Screen state"): snake_case keys, each absent while the game does not show
 * it. This is read here and turned into the agent's closed `ScreenState`; keys outside this list are ignored, so nothing else reaches a model.
 */
const MOD_KINDS = ["world", "inventory", "container", "crafting", "furnace", "chat", "death", "pause", "menu", "other"] as const;

const ModScreenSchema = Type.Object({
	screen: Type.Union(MOD_KINDS.map((k) => Type.Literal(k))),
	title: Type.Optional(Type.String()),
	hud: Type.Optional(
		Type.Object({
			health: Type.Optional(Type.Number()),
			hunger: Type.Optional(Type.Number()),
			armor: Type.Optional(Type.Number()),
			air: Type.Optional(Type.Number()),
			experience_level: Type.Optional(Type.Number()),
		}),
	),
	hotbar: Type.Optional(
		Type.Object({
			selected: Type.Integer(),
			slots: Type.Array(Type.Union([Type.Null(), Type.Object({ name: Type.String(), count: Type.Integer(), durability: Type.Optional(Type.Number()) })])),
		}),
	),
	slots: Type.Optional(
		Type.Array(
			Type.Object({
				index: Type.Integer(),
				group: Type.Optional(Type.Union(SLOT_GROUPS.map((g) => Type.Literal(g)))),
				group_index: Type.Optional(Type.Integer()),
				name: Type.Optional(Type.String()),
				count: Type.Integer(),
			}),
		),
	),
	carried: Type.Optional(Type.Object({ name: Type.String(), count: Type.Integer() })),
	effects: Type.Optional(Type.Array(Type.Object({ name: Type.String(), level: Type.Integer() }))),
	inventory: Type.Optional(
		Type.Array(
			Type.Object({ group: Type.Union((["hotbar", "inventory", "armor", "offhand"] as const).map((g) => Type.Literal(g))), group_index: Type.Integer(), name: Type.String(), count: Type.Integer() }),
		),
	),
	sky: Type.Optional(Type.Union((["day", "dusk", "night", "dawn"] as const).map((t) => Type.Literal(t)))),
	weather: Type.Optional(Type.Union((["clear", "rain", "thunder"] as const).map((t) => Type.Literal(t)))),
});

const KIND = {
	world: "game",
	inventory: "inventory",
	container: "container",
	crafting: "crafting",
	furnace: "container",
	chat: "chat",
	death: "death",
	pause: "menu",
	menu: "menu",
	other: "other",
} as const satisfies Record<(typeof MOD_KINDS)[number], ScreenKind>;

const clip = (line: string): string => (line.length <= 200 ? line : `${line.slice(0, 199)}…`);

/** The vanilla HUD hides the armor bar at 0 and the level number at 0, so those default to 0. Without health and hunger there is no HUD. */
function hudOf(raw: { health?: number; hunger?: number; armor?: number; air?: number; experience_level?: number } | undefined): Hud | null {
	if (raw?.health === undefined || raw.hunger === undefined) return null;

	return { health: raw.health, hunger: raw.hunger, armor: raw.armor ?? 0, air: raw.air ?? null, xpLevel: raw.experience_level ?? 0 };
}

function hotbarStackOf(raw: { name: string; count: number; durability?: number }): HotbarStack {
	const stack: HotbarStack = { name: clip(raw.name), count: raw.count };

	if (raw.durability !== undefined) stack.durability = raw.durability;

	return stack;
}

export function parseModScreen(raw: JsonValue): Result<ScreenState, BadScreenState> {
	if (!Value.Check(ModScreenSchema, raw)) return Result.err(new BadScreenState({ message: "GET /screen did not answer a screen state" }));
	const kind: ScreenKind = KIND[raw.screen];
	const slotted = kind === "inventory" || kind === "container" || kind === "crafting";

	return parseScreenState({
		kind,
		title: raw.title === undefined ? null : clip(raw.title),
		hud: hudOf(raw.hud),
		hotbar:
			raw.hotbar === undefined
				? null
				: {
						selected: raw.hotbar.selected,
						slots: raw.hotbar.slots.map((stack) => (stack === null ? null : hotbarStackOf(stack))),
					},
		slots: slotted
			? (raw.slots ?? []).slice(0, 120).map((s) => ({
					slot: s.index,
					place: s.group === undefined || s.group_index === undefined ? null : { group: s.group, index: s.group_index },
					item: s.name === undefined ? null : clip(s.name),
					count: s.count,
					tooltip: null,
				}))
			: [],
		carried: slotted && raw.carried !== undefined ? { item: clip(raw.carried.name), count: raw.carried.count } : null,
		effects: raw.effects?.slice(0, 64).map(({ name, level }) => ({ name: clip(name), level })) ?? null,
		inventory: raw.inventory?.slice(0, 41).map(({ group, group_index, name, count }) => ({ group, index: group_index, item: { name: clip(name), count } })) ?? null,
		sky: raw.sky ?? null,
		weather: raw.weather ?? null,
	});
}
