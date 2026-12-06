import { type AssistantMessage, type Message, messageText } from "../../../sandbox/src/records.ts";
import { stopNudge } from "../../../sandbox/src/main-loop/prompts.ts";
import { unstamped } from "./session.ts";

/** How every stop nudge starts, whatever time it tells and whichever version of it the run had: `The run is still going:`. */
const NUDGE_OPENING = stopNudge(0, []).slice(0, stopNudge(0, []).indexOf(":") + 1);

/** A nudge at a stop: the harness sends one only when the turn has ended and nothing of the agent's runs (`openStops`). */
export const isNudge = (message: Message | undefined): boolean => message?.role === "user" && unstamped(messageText(message.content)).startsWith(NUDGE_OPENING);

/** An assistant message that calls no tool: it acts on nothing and ends the turn. */
export const isTextOnly = (message: Message | undefined): message is AssistantMessage => message?.role === "assistant" && !message.content.some((part) => part.type === "toolCall");

/** Whether message `at` is a text-only reply that answers a stop nudge; a failed or aborted model call is not a reply. */
export const answersNudge = (messages: readonly Message[], at: number): boolean => {
	const message = messages[at];

	return isTextOnly(message) && (message.stopReason === "stop" || message.stopReason === "length") && isNudge(messages[at - 1]);
};
