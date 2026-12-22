import type { ClickTarget, TapKey } from "./bridge/domain.ts";
import type { ControlFence } from "./bridge/ids.ts";
import type { ScreenState, SlotGroup as AgentSlotGroup } from "./bridge/screen.ts";
import type * as sdk from "../../mcsdk/src/public.ts";
import { type Static, Type } from "typebox";
import { type Game, ONE_SHOT_MS } from "./game.ts";
import type { ActionOutcome } from "./protocol.ts";

/** The longest hold of a button, in milliseconds: as long as a move. */
const MAX_HOLD_MS = 10_000;

const Button = Type.Union([Type.Literal("attack"), Type.Literal("use")]);

const TAP_OF = {
	inventory: "inventory",
	"close-screen": "close_screen",
	drop: "drop",
	respawn: "respawn",
	"hotbar-1": "hotbar-1",
	"hotbar-2": "hotbar-2",
	"hotbar-3": "hotbar-3",
	"hotbar-4": "hotbar-4",
	"hotbar-5": "hotbar-5",
	"hotbar-6": "hotbar-6",
	"hotbar-7": "hotbar-7",
	"hotbar-8": "hotbar-8",
	"hotbar-9": "hotbar-9",
} as const satisfies Record<sdk.Key, TapKey>;

const Key = Type.Union([
	Type.Literal("inventory"),
	Type.Literal("close-screen"),
	Type.Literal("drop"),
	Type.Literal("respawn"),
	Type.Literal("hotbar-1"),
	Type.Literal("hotbar-2"),
	Type.Literal("hotbar-3"),
	Type.Literal("hotbar-4"),
	Type.Literal("hotbar-5"),
	Type.Literal("hotbar-6"),
	Type.Literal("hotbar-7"),
	Type.Literal("hotbar-8"),
	Type.Literal("hotbar-9"),
]);

const SlotGroup = Type.Union([
	Type.Literal("hotbar"),
	Type.Literal("inventory"),
	Type.Literal("armor"),
	Type.Literal("offhand"),
	Type.Literal("crafting"),
	Type.Literal("result"),
	Type.Literal("container"),
]);

const closedObject = <P extends Parameters<typeof Type.Object>[0]>(properties: P) => Type.Object(properties, { additionalProperties: false });

const InteractInput = Type.Union([closedObject({ click: Button }), closedObject({ hold: Button, durationMs: Type.Integer({ minimum: 1, maximum: MAX_HOLD_MS }) }), closedObject({ key: Key })]);

const GuiTarget = Type.Union([
	closedObject({ group: SlotGroup, index: Type.Integer({ minimum: 0, maximum: 999 }) }),
	closedObject({ x: Type.Number({ minimum: 0, maximum: 1 }), y: Type.Number({ minimum: 0, maximum: 1 }) }),
]);

/** The arguments of `interact`: one input, a button clicked or held or a key pressed. */
export const InteractArgs = { input: InteractInput };

/** The arguments of `gui.click`: a slot by group and index or a point, the mouse button, shift, and the screen id of the observation the click was chosen on. */
export const GuiClickArgs = {
	target: GuiTarget,
	button: Type.Optional(Type.Union([Type.Literal("left"), Type.Literal("right")])),
	shift: Type.Optional(Type.Boolean()),
	screen: Type.Integer({ minimum: 1 }),
};

const GuiClickSchema = closedObject(GuiClickArgs);

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

const _sameContract: [Same<Static<typeof InteractInput>, sdk.InteractInput>, Same<Static<typeof GuiClickSchema>, sdk.ClickArgs>, Same<Static<typeof SlotGroup>, AgentSlotGroup>] = [true, true, true];

void _sameContract;

/** A click or a key is a one-shot input beside the hold; a held button is a hold, so it replaces the running move or hold. */
export const interact = (game: Game, prefix: string, fence: ControlFence, input: sdk.InteractInput): Promise<ActionOutcome> => {
	if ("click" in input) return game.send(prefix, fence, { kind: "tap", key: input.click }, ONE_SHOT_MS);

	if ("hold" in input) return game.send(prefix, fence, { kind: "keys", keys: [input.hold] }, input.durationMs);

	return game.send(prefix, fence, { kind: "tap", key: TAP_OF[input.key] }, ONE_SHOT_MS);
};

/** A point as it is, or the open menu's own index of the slot at that group and index; null when the screen shows no such slot. */
const clickTarget = (screen: ScreenState | null, target: sdk.GuiTarget): ClickTarget | null => {
	if (!("group" in target)) return { x: target.x, y: target.y };
	const slot = screen?.slots.find(({ place }) => place?.group === target.group && place.index === target.index);

	return slot === undefined ? null : { slot: slot.slot };
};

/**
 * Clicks on the screen the newest frame shows, when it is `args.screen`: a slot is found there by its group and index, and the click is sent as chosen on that frame,
 * whatever frames other calls fetch meanwhile, so the mod refuses it if another screen opened since. A screen already gone is `StaleScreen`, as is a slot click on a frame whose screen
 * state could not be read with it (a menu kept changing between the two reads), and a slot the screen does not show is a bad argument.
 */
export const guiClick = async (game: Game, prefix: string, fence: ControlFence, args: sdk.ClickArgs): Promise<ActionOutcome> => {
	const frame = await game.newestFrame();

	if (frame === null) return { ok: false, error: { kind: "ClientGone", phase: "dispatch" } };

	if (frame.screenId !== args.screen || ("group" in args.target && frame.screen === null)) return { ok: false, error: { kind: "StaleScreen", phase: "application" } };
	const at = clickTarget(frame.screen, args.target);

	if (at === null) return { ok: false, error: { kind: "BadArgument", phase: "validation", field: "target", message: "the screen shows no slot of that group and index" } };

	return game.send(prefix, fence, { kind: "ui-click", at, button: args.button ?? "left", modifier: args.shift === true ? "shift" : "none" }, ONE_SHOT_MS, frame.ref);
};
