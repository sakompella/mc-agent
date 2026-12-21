import { Result } from "better-result";
import type { BusyReason, Failure } from "./public.ts";
import type { BotError, BotProblem, BotRefusal } from "./public-bot.ts";

/** What a `Busy` error is told, by why the client refused the input: no `reason` is a rate limit, or an input that reached the client out of order. */
const busyFailure = (reason: BusyReason | undefined): Failure => {
	if (reason === "expired") return { code: "timeout", hint: "the client did not apply the input in time: observe to see where things are, then call again" };

	if (reason === "unready") return { code: "busy", hint: "the client cannot take input for a moment: wait a few seconds, observe, then call again" };

	return reason === "unsupported"
		? { code: "unsupported", hint: "this client cannot take that input: use another way to do it" }
		: { code: "busy", hint: "too many requests: wait a moment, then call again" };
};

/** What a `NoTarget` refusal is told, by its reason. */
const NO_TARGET_FAILURES = {
	"read-off": { code: "read_off", hint: "this run has the crosshair read off: look at what observe shows, and use bot.hold('attack', ...) with your own condition" },
	"out-of-reach": { code: "out_of_reach", hint: "the block is too far: walk closer, then mine again" },
	nothing: { code: "not_found", hint: "nothing is under the crosshair: turn with bot.look or bot.aim until observe shows a block, then mine again" },
} as const satisfies Record<Extract<BotRefusal, { kind: "NoTarget" }>["reason"], Failure>;

/** The `code` and `hint` of an error: what a bot call that failed with it should be told. */
export const failureOf = (error: BotProblem): Failure => {
	switch (error.kind) {
		case "BadArgument":
			return { code: "bad_argument", hint: `fix the argument${error.field === "" ? "" : ` "${error.field}"`} as the message says, then call again` };
		case "ReadOff":
			return { code: "read_off", hint: `this run has the ${error.read} read off: call without it, or work from what observe gives` };
		case "NoControl":
			return { code: "no_control", hint: "call core.takeControl() first, then call again" };
		case "Preempted":
			return { code: "preempted", hint: "another program took control: take it back with core.takeControl() if you still need it" };
		case "StaleCommand":
			return { code: "stale", hint: "control changed while the call was on its way: take control, observe, and call again" };
		case "StaleScreen":
			return { code: "stale", hint: "the screen changed before the click landed: observe, then click again on the screen you see" };
		case "ScreenNotClickable":
			return { code: "not_clickable", hint: "this screen takes no clicks there: only item menus do" };
		case "Busy":
			return busyFailure(error.reason);
		case "ClientGone":
			return { code: "client_gone", hint: "the game client is gone and the run cannot send input any more: finish what you can without it" };
		case "ApplicationUnknown":
			return { code: "unknown_outcome", hint: "the input may or may not have been applied: observe before you send it again" };
		case "Cancelled":
			return { code: "cancellation", hint: "your control ended: call core.takeControl() to go on" };
		case "NoItem":
			return { code: "missing_item", hint: `no stack of ${error.item} is where the step needs it: check observe().inventory and the hotbar` };
		case "Aborted":
			return { code: "aborted", hint: "the signal you passed was already aborted, so nothing was sent: make a new signal, or call without one" };
		case "WrongScreen":
			return { code: "wrong_screen", hint: "open or close screens as the message says (a key press, inventory or close-screen, does it; a crafting table opens when you use it), then call again" };
		case "NoTarget":
			return NO_TARGET_FAILURES[error.reason];
	}
};

/** `error` with its `code` and `hint`. */
export const coded = (error: BotProblem): BotError => ({ ...error, ...failureOf(error) });

/** `result` with its error, if it is one, coded. */
export const codedResult = <T>(result: Result<T, BotProblem>): Result<T, BotError> => result.mapError(coded);
