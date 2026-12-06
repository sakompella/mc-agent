import { type Effect, Predicate } from "effect";
import type { ServerEvent } from "./telemetry.ts";

/** A line of chat in server order, from the run's telemetry. */
export interface ChatLine {
	readonly player: string;
	readonly message: string;
}

const WHISPER = /^\/(?:minecraft:)?(?:msg|tell|w)\s+\S+\s+(\S.*)$/is;

/**
 * What a player said, from one server event: a chat line, or the text of a whisper (`/msg`, `/tell` or `/w`, to anyone) the plugin records as a command. Nothing for
 * another event or command.
 */
export const spokenIn = (event: ServerEvent): ChatLine | undefined => {
	const { player } = event;
	const message = event["message"];
	const command = event["command"];

	if (player === null) return undefined;

	if (event.type === "chat") return Predicate.isString(message) ? { player, message } : undefined;

	if (event.type !== "command" || !Predicate.isString(command)) return undefined;
	const whisper = WHISPER.exec(command);

	return whisper?.[1] === undefined ? undefined : { player, message: whisper[1].trim() };
};

/** The run's chat so far, whispers included; none before the recording starts. */
export type Chat = Effect.Effect<ReadonlyArray<ChatLine>>;

const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];

/** The whole numbers a chat line says, as digits or as words up to twelve. */
export const numbersIn = (text: string): ReadonlySet<number> =>
	new Set((text.toLowerCase().match(/[a-z]+|\d+/g) ?? []).flatMap((word) => (/^\d+$/.test(word) ? [Number(word)] : NUMBER_WORDS.includes(word) ? [NUMBER_WORDS.indexOf(word)] : [])));
