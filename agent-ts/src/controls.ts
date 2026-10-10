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
const NO_AMOUNT = ["stop", "close_menu", "respawn", "done"] as const;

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

const MAX_REASON = 200;
const isOneOf = <T extends number>(options: readonly T[], value: unknown): value is T => options.includes(value as T);
const isHeld = (control: string): control is HeldControl => Object.hasOwn(HELD_KEYS, control);
const isTurn = (control: string): control is TurnControl => Object.hasOwn(TURN_SIGN, control);
const isPlain = (control: string): control is PlainControl => (NO_AMOUNT as readonly string[]).includes(control);

export const stop = (reason: string): Action => ({ control: "stop", amount: null, reason: reason.slice(0, MAX_REASON) });

const FENCE = "```";
const removePrefix = (text: string, prefix: string) => (text.startsWith(prefix) ? text.slice(prefix.length) : text);
const removeSuffix = (text: string, suffix: string) => (text.endsWith(suffix) ? text.slice(0, -suffix.length) : text);

/** An action, and why the reply was turned into a `stop` instead, if it was. */
export type Parsed = { action: Action; error: string | null };

/** The reply is JSON, optionally in a code fence. Anything invalid becomes `stop`, as in v0.1's `parse_action`. */
export function parseReply(text: string): Parsed {
	const failed = (error: string): Parsed => ({ action: stop(`${error}: ${text}`), error });
	let raw: unknown;
	try {
		raw = JSON.parse(removeSuffix(removePrefix(removePrefix(text.trim(), `${FENCE}json`), FENCE), FENCE).trim());
	} catch {
		return failed("unparsable reply");
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw) || !("control" in raw)) return failed("unparsable reply");
	const fields = raw as { control: unknown; reason?: unknown; duration_ms?: unknown; turn_deg?: unknown };
	if (typeof fields.control === "object" && fields.control !== null) return failed("unparsable reply");
	const reason = String(fields.reason ?? "").slice(0, MAX_REASON);
	const { control } = fields;
	if (typeof control === "string") {
		if (isHeld(control) && isOneOf(PULSE_MS, fields.duration_ms)) return { action: { control, amount: fields.duration_ms, reason }, error: null };
		if (isTurn(control) && isOneOf(TURN_DEG, fields.turn_deg)) return { action: { control, amount: fields.turn_deg, reason }, error: null };
		if (isPlain(control)) return { action: { control, amount: null, reason }, error: null };
	}
	return failed("invalid action");
}

export const parseAction = (text: string): Action => parseReply(text).action;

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
