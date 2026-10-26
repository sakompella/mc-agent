import { Rcon, type RconUnavailable } from "@lamo/tools/rcon";
import { Effect, Schema } from "effect";

export class UnexpectedReply extends Schema.TaggedError<UnexpectedReply>()("UnexpectedReply", { what: Schema.String, reply: Schema.String }) {
	override get message(): string {
		return `${this.what} is not in this reply: ${this.reply.slice(0, 200)}`;
	}
}

export class PlayerOffline extends Schema.TaggedError<PlayerOffline>()("PlayerOffline", { player: Schema.String, reply: Schema.String }) {
	override get message(): string {
		return `${this.player} is not on the server: ${this.reply.slice(0, 200)}`;
	}
}

/** Why reading the game over RCON gave no answer. */
export type ReadFailure = RconUnavailable | UnexpectedReply | PlayerOffline;

export type Position = readonly [x: number, y: number, z: number];

const FOUND = /Found (\d+) matching item\(s\) on player/;

const SCORE = /has (-?\d+) \[/;

const DEATHS = /has (\d+)/;

const DECIMAL = /-?\d+\.\d+/g;

const ask = (command: string) => Rcon.use((rcon) => rcon.command(command));

/** How many of `item` (an id or a `#tag`) the player carries, from `clear` with a count of 0, which removes nothing. */
export const countItem = (player: string, item: string): Effect.Effect<number, ReadFailure, Rcon> =>
	Effect.flatMap(ask(`clear ${player} ${item} 0`), (reply): Effect.Effect<number, ReadFailure> => {
		const found = FOUND.exec(reply);

		if (found?.[1] !== undefined) return Effect.succeed(Number(found[1]));

		if (reply.includes("No items were found")) return Effect.succeed(0);

		if (reply.includes("No player was found")) return Effect.fail(new PlayerOffline({ player, reply }));

		return Effect.fail(new UnexpectedReply({ what: `the count of ${item} on ${player}`, reply }));
	});

export const hasAdvancement = (player: string, advancement: string): Effect.Effect<boolean, ReadFailure, Rcon> =>
	Effect.flatMap(ask(`execute if entity @a[name=${player},advancements={${advancement}=true}]`), (reply): Effect.Effect<boolean, ReadFailure> => {
		if (reply.startsWith("Test passed")) return Effect.succeed(true);

		if (reply.startsWith("Test failed")) return Effect.succeed(false);

		return Effect.fail(new UnexpectedReply({ what: `the advancement ${advancement} of ${player}`, reply }));
	});

/** The player's score, 0 while none is set: vanilla sets none until the first count. */
export const readScore = (player: string, objective: string): Effect.Effect<number, ReadFailure, Rcon> =>
	Effect.flatMap(ask(`scoreboard players get ${player} ${objective}`), (reply): Effect.Effect<number, ReadFailure> => {
		const found = SCORE.exec(reply);

		if (found?.[1] !== undefined) return Effect.succeed(Number(found[1]));

		if (reply.includes("none is set")) return Effect.succeed(0);

		return Effect.fail(new UnexpectedReply({ what: `the score ${objective} of ${player}`, reply }));
	});

export const readPosition = (player: string): Effect.Effect<Position, ReadFailure, Rcon> =>
	Effect.flatMap(ask(`data get entity ${player} Pos`), (reply): Effect.Effect<Position, ReadFailure> => {
		const [x, y, z, ...rest] = (reply.match(DECIMAL) ?? []).map(Number);

		if (x === undefined || y === undefined || z === undefined || rest.length > 0) return Effect.fail(new PlayerOffline({ player, reply }));

		return Effect.succeed([x, y, z] as const);
	});

/** Deaths counted by the run's `deaths` objective; unset until the first death. */
export const deathCount = (player: string): Effect.Effect<number, RconUnavailable, Rcon> =>
	Effect.map(ask(`scoreboard players get ${player} deaths`), (reply) => Number(DEATHS.exec(reply)?.[1] ?? 0));
