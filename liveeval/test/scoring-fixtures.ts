import { scriptedRcon } from "@lamo/tools/testing/scripted-rcon";
import { Effect } from "effect";
import type { Position } from "../src/replies.ts";
import type { End, Scoring } from "../src/scoring.ts";

export interface Fed {
	readonly score: Scoring;
	readonly end: End | undefined;
	readonly commands: ReadonlyArray<string>;
	/** How many polls it took. */
	readonly played: number;
}

/** Polls `score` at each `[at, position]`, as the runner does, until a poll ends it; `reply` answers every command. */
export const feed = (score: Scoring, polls: ReadonlyArray<readonly [number, Position]>, reply: (command: string, at: number) => string = () => "", player = "lamo"): Fed => {
	let current = score;
	let end: End | undefined;
	const commands: Array<string> = [];
	let played = 0;

	for (const [at, position] of polls) {
		played += 1;
		const rcon = scriptedRcon((command) => reply(command, at));

		current = Effect.runSync(Effect.provide(current.poll(player, at, position), rcon.layer));
		commands.push(...rcon.commands);
		end = current.end(at);

		if (end !== undefined) break;
	}

	return { score: current, end, commands, played };
};

export const still = (seconds: number, step: number, position: Position): Array<readonly [number, Position]> =>
	Array.from({ length: Math.round(seconds / step) + 1 }, (_, n) => [Math.round(n * step * 10) / 10, position] as const);
