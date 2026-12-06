import type { AssistantMessage, Message } from "../../../sandbox/src/records.ts";
import { valueText } from "./flags.ts";
import { answersNudge, isNudge, isTextOnly } from "./nudge.ts";
import type { Play } from "./session.ts";

/** The characters of a message's thinking, without the placeholder of redacted reasoning, which is not trained as thinking. */
export const thinkingChars = (message: Message | undefined): number =>
	message?.role === "assistant" ? message.content.reduce((total, part) => total + (part.type === "thinking" && part.thinking !== "[Reasoning redacted]" ? part.thinking.trim().length : 0), 0) : 0;

const busyAt = (play: Play, at: number): boolean | undefined => play.busy?.some(([start, end]) => start <= at && at < end);

/**
 * Whether the text-only turn of message `at` gave up playing: it answers a stop nudge without acting, a stop nudge follows it, or the trace says nothing of the
 * agent's ran when it was written. A text-only turn that yields to a bash command, a program or a heartbeat that still runs is none: the event it waits for
 * starts the next turn.
 */
export const idles = (messages: readonly Message[], play: Play, at: number): boolean => {
	const message = messages[at];

	if (!isTextOnly(message)) return false;

	if (answersNudge(messages, at)) return true;
	const next = messages.slice(at + 1).find((later) => later.role !== "assistant");

	if (isNudge(next)) return true;

	return busyAt(play, message.timestamp) === false;
};

/** A call on the SDK in a turn's code: `core.say(`, `mcsdk.core.observe(`, `bot.walk(`. */
const SDK_CALL = /\b(?:core|bot)\.(\w+)\s*\(/g;

/** SDK calls that neither act in the game nor say anything: they read, take control or report back. */
const QUIET_CALLS = new Set(["takeControl", "releaseControl", "observe", "state", "notify", "events", "waitFor", "say"]);

/** An objective that asks for chat: an answer, a report or narration in the game's chat. */
const CHAT_OBJECTIVE = /\b(?:say|says|said|tell|answer|chat|reply|narrate|announce)\b/i;

const callText = (message: AssistantMessage): string => message.content.flatMap((part) => (part.type === "toolCall" ? Object.values(part.arguments).map(valueText) : [])).join("\n");

/**
 * Whether the turn of `message` only chats when its objective asks for no chat: its code says something in the game's chat (a status line to teammates, mostly) and
 * makes no other call that acts in the game. Training on it teaches status chat, which a task that scores the first chat line takes as the answer.
 */
export const chatsOnly = (message: Message | undefined, objective: string): boolean => {
	if (message?.role !== "assistant" || CHAT_OBJECTIVE.test(objective)) return false;
	const calls = [...callText(message).matchAll(SDK_CALL)].map((match) => match[1] ?? "");

	return calls.includes("say") && calls.every((call) => QUIET_CALLS.has(call));
};

/**
 * The assistant turns that said `claims` in chat: for each, the last turn at or before its time whose tool calls hold its words, else, for words a program
 * built, the last turn at or before its time.
 */
export const claimTurns = (messages: readonly Message[], claims: readonly { readonly claim: string; readonly at: number }[]): Set<number> =>
	new Set(
		claims.flatMap((claim) => {
			const before = messages.flatMap((message, at) => (message.role === "assistant" && message.timestamp <= claim.at ? [{ at, text: callText(message) }] : []));
			const turn = before.findLast(({ text }) => text.includes(claim.claim)) ?? before.at(-1);

			return turn === undefined ? [] : [turn.at];
		}),
	);
