import type { JsonValue } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { Result, TaggedError } from "better-result";
import { Value } from "typebox/value";
import { HURT_CAUSES, type EventBody } from "../../../mcsdk/src/public-events.ts";
import type { BootId } from "./ids.ts";
import { bootId, TEXT, text } from "./ids.ts";

/** The events of the journal that the mod reports: what hurt the player, whispers, and the loss and return of the connection. */
export type ModEvent = Extract<EventBody, { kind: "whisper" | "hurt" | "disconnected" | "reconnected" }>;

/** One mod event and its number, from 1 within the mod's boot. */
export type GameEventRow = { seq: number; event: ModEvent };

/** As `ChatRead`: `oldest` is the number of the oldest event the mod still holds, or `newest + 1` when it holds none. */
export type GameEventRead = { boot: BootId; oldest: number; newest: number; events: readonly GameEventRow[] };

/** The last event the session has taken in. */
export type GameEventCursor = { boot: BootId; seq: number };

class BadGameEvents extends TaggedError("BadGameEvents")<{ message: string }> {}

const Name = Type.String({ minLength: 1, maxLength: TEXT.name });

const WireAttacker = Type.Object(
	{
		kind: Type.String({ pattern: "^[a-z][a-z0-9_]{0,47}$" }),
		blocks: Type.Optional(Type.Integer({ minimum: 1, maximum: 12 })),
		side: Type.Union([Type.Literal("left"), Type.Literal("ahead"), Type.Literal("right")]),
	},
	{ additionalProperties: false },
);

const Seq = Type.Integer({ minimum: 1 });

const WireEvent = Type.Union([
	Type.Object(
		{ seq: Seq, kind: Type.Literal("hurt"), cause: Type.Union(HURT_CAUSES.map((cause) => Type.Literal(cause))), amount: Type.Integer({ minimum: 0 }), attacker: Type.Optional(WireAttacker) },
		{ additionalProperties: false },
	),
	Type.Object({ seq: Seq, kind: Type.Literal("whisper"), from: Name, to: Type.String({ maxLength: TEXT.name }), text: Type.String(), own: Type.Boolean() }, { additionalProperties: false }),
	Type.Object({ seq: Seq, kind: Type.Literal("disconnected"), reason: Type.String(), rejoining: Type.Boolean() }, { additionalProperties: false }),
	Type.Object({ seq: Seq, kind: Type.Literal("reconnected"), attempts: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
]);

const WireRead = Type.Object(
	{ boot: Type.String({ minLength: 1 }), oldest: Type.Integer({ minimum: 1 }), newest: Type.Integer({ minimum: 0 }), events: Type.Array(WireEvent) },
	{ additionalProperties: false },
);

/** The body of `GET /game-events`. Text is bounded here, since the mod's own bound is not a promise this side can rely on. */
export function parseGameEventRead(raw: JsonValue): Result<GameEventRead, BadGameEvents> {
	if (!Value.Check(WireRead, raw)) return Result.err(new BadGameEvents({ message: "GET /game-events did not answer game events" }));

	return Result.ok({
		boot: bootId(raw.boot),
		oldest: raw.oldest,
		newest: raw.newest,
		events: raw.events.map((row): GameEventRow => {
			switch (row.kind) {
				case "hurt": {
					const hurt: Extract<ModEvent, { kind: "hurt" }> = { kind: "hurt", cause: row.cause, amount: row.amount };

					if (row.attacker !== undefined) hurt.attacker = row.attacker;

					return { seq: row.seq, event: hurt };
				}

				case "whisper":
					return { seq: row.seq, event: { kind: "whisper", from: row.from, to: row.to, text: text(row.text, TEXT.message), own: row.own } };
				case "disconnected":
					return { seq: row.seq, event: { kind: "disconnected", reason: text(row.reason, TEXT.note), rejoining: row.rejoining } };
				case "reconnected":
					return { seq: row.seq, event: { kind: "reconnected", attempts: row.attempts } };
			}
		}),
	});
}

/**
 * The events a read of the mod adds to the journal, oldest first. A run's first read takes none: it marks where the run starts, so events from before it are not its own.
 * A new boot gives all its events.
 */
export function gameEventIntake(cursor: GameEventCursor | null, read: GameEventRead): readonly GameEventRow[] {
	if (cursor === null) return [];
	const ordered = [...read.events].sort((a, b) => a.seq - b.seq);

	return cursor.boot === read.boot ? ordered.filter((row) => row.seq > cursor.seq) : ordered;
}
