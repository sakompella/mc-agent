import { Effect, Layer } from "effect";
import { Rcon } from "../rcon.ts";

export interface ScriptedRcon {
	readonly layer: Layer.Layer<Rcon>;
	/** The commands received, in order. */
	readonly commands: ReadonlyArray<string>;
}

/** An Rcon in process that answers each command with `reply`. */
export const scriptedRcon = (reply: (command: string) => string): ScriptedRcon => {
	const commands: Array<string> = [];

	const command = (text: string) =>
		Effect.sync(() => {
			commands.push(text);

			return reply(text);
		});

	return { layer: Layer.succeed(Rcon, Rcon.of({ command })), commands };
};
