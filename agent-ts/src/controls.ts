import { StringEnum, type Static, Type } from "@earendil-works/pi-ai";

export const PULSE_MS = [250, 500, 1000] as const;
export const TURN_DEG = [15, 45, 90] as const;

const HELD_KEYS = {
	forward: ["forward"],
	jump_forward: ["forward", "jump"],
	strafe_left: ["left"],
	strafe_right: ["right"],
	back_off: ["back"],
} as const;
const TURN_SIGN = { turn_left: -1, turn_right: 1 } as const;
const NO_AMOUNT = ["stop", "close_menu", "respawn"] as const;

export type Pulse = (typeof PULSE_MS)[number];
export type Turn = (typeof TURN_DEG)[number];
export type HeldControl = keyof typeof HELD_KEYS;
export type TurnControl = keyof typeof TURN_SIGN;
export type PlainControl = (typeof NO_AMOUNT)[number];
export type Control = HeldControl | TurnControl | PlainControl;

export const CONTROLS = [...(Object.keys(HELD_KEYS) as HeldControl[]), ...(Object.keys(TURN_SIGN) as TurnControl[]), ...NO_AMOUNT] as const;

/** One bounded control. The amount is a pulse in ms for held keys, degrees for turns, and absent otherwise. */
export type Action =
	| { control: HeldControl; amount: Pulse; reason: string }
	| { control: TurnControl; amount: Turn; reason: string }
	| { control: PlainControl; amount: null; reason: string };

export const ActParams = Type.Object({
	control: StringEnum(CONTROLS, { description: "The control to send." }),
	duration_ms: Type.Optional(
		Type.Unsafe<Pulse>({ type: "integer", enum: [...PULSE_MS], description: "Pulse length. Required for moving controls." }),
	),
	turn_deg: Type.Optional(
		Type.Unsafe<Turn>({ type: "integer", enum: [...TURN_DEG], description: "Required for turn_left and turn_right." }),
	),
	reason: Type.String({ description: "One short line: why this control." }),
});
export type ActArgs = Static<typeof ActParams>;

export type Parsed = { ok: true; action: Action } | { ok: false; why: string; action: Action };

const MAX_REASON = 200;
const isOneOf = <T extends number>(options: readonly T[], value: unknown): value is T => options.includes(value as T);
const isHeld = (c: Control): c is HeldControl => c in HELD_KEYS;
const isTurn = (c: Control): c is TurnControl => c in TURN_SIGN;

export const stop = (reason: string): Action => ({ control: "stop", amount: null, reason: reason.slice(0, MAX_REASON) });

/** Anything invalid becomes `stop`, with `why` for the model. The schema already rejects bad enum values. */
export function parseAct(args: ActArgs): Parsed {
	const reason = args.reason.slice(0, MAX_REASON);
	const { control } = args;
	if (isHeld(control)) {
		if (isOneOf(PULSE_MS, args.duration_ms)) return { ok: true, action: { control, amount: args.duration_ms, reason } };
		return invalid(`${control} needs duration_ms, one of ${PULSE_MS.join(", ")}`);
	}
	if (isTurn(control)) {
		if (isOneOf(TURN_DEG, args.turn_deg)) return { ok: true, action: { control, amount: args.turn_deg, reason } };
		return invalid(`${control} needs turn_deg, one of ${TURN_DEG.join(", ")}`);
	}
	return { ok: true, action: { control, amount: null, reason } };
}

function invalid(why: string): Parsed {
	return { ok: false, why, action: stop(`invalid action: ${why}`) };
}

export type InputBody = {
	release_all: true;
	hold?: string[];
	hold_ms?: number;
	look?: { yaw_deg: number };
	tap?: string[];
};

/** The bridge request. A pulse replaces whatever was held; held keys expire after hold_ms. */
export function inputBody(action: Action): InputBody {
	const body: InputBody = { release_all: true };
	const { control } = action;
	if (isHeld(control) && action.amount !== null) {
		body.hold = [...HELD_KEYS[control]];
		body.hold_ms = action.amount;
	} else if (isTurn(control) && action.amount !== null) {
		body.look = { yaw_deg: TURN_SIGN[control] * action.amount };
	} else if (control === "close_menu") {
		body.tap = ["close_screen"];
	} else if (control === "respawn") {
		body.tap = ["respawn"];
	}
	return body;
}

/** How long the player keeps moving after the request. Turns and taps are instant. */
export const pulseMs = (action: Action): number => (isHeld(action.control) && action.amount !== null ? action.amount : 0);
