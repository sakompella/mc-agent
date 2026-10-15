import { Result, TaggedError } from "better-result";

/** A player name that starts with `tb_`, so test bots are never mistaken for `lamo` (ADR-0026). */
export type BotName = string & { readonly __brand: "BotName" };

export class InvalidBotName extends TaggedError("InvalidBotName")<{ name: string; message: string }> {}

/** Minecraft allows 16 characters of letters, digits and underscores. */
const BOT_NAME = /^tb_[A-Za-z0-9_]{1,13}$/;

export function parseBotName(raw: string): Result<BotName, InvalidBotName> {
	if (!BOT_NAME.test(raw)) {
		return Result.err(new InvalidBotName({ name: raw, message: `"${raw}" is not a bot name: use tb_ and up to 13 letters, digits or underscores` }));
	}

	// SAFETY: the pattern accepted the text, so it is a well-formed bot name.
	return Result.ok(raw as BotName);
}
