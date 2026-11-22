import { headingOf, verticalOf } from "../../../mcsdk/src/around.ts";
import type { Around, AroundSpot } from "../../../mcsdk/src/public.ts";
import { present } from "../../../mcsdk/src/present.ts";
import type { JsonValue } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { Result, TaggedError } from "better-result";
import { Value } from "typebox/value";
import { Name } from "./sight.ts";

class BadAround extends TaggedError("BadAround")<{ message: string }> {}

/** The most places of block ids and of entities one answer carries: 3 of each of 64 ids, 4 of each of 16 kinds (`mod/README.md`, "Around"). */
const MAX_BLOCKS = 192;

const MAX_ENTITIES = 64;

/** How far the mod looks, with a block for the middle of a thing. */
const MAX_DISTANCE = 49;

const Coordinate = Type.Number();

const SpotFields = {
	blocks: Type.Number({ minimum: 0, maximum: MAX_DISTANCE }),
	turn: Type.Object({ yaw: Type.Integer({ minimum: -180, maximum: 180 }), pitch: Type.Integer({ minimum: -90, maximum: 90 }) }, { additionalProperties: false }),
	at: Type.Optional(Type.Object({ x: Coordinate, y: Coordinate, z: Coordinate }, { additionalProperties: false })),
};

const PlayerName = Type.String({ pattern: "^[A-Za-z0-9_]{1,16}$" });

const BlockSchema = Type.Object({ name: Name, ...SpotFields }, { additionalProperties: false });

const EntitySchema = Type.Object({ kind: Name, name: Type.Optional(PlayerName), item: Type.Optional(Name), ...SpotFields }, { additionalProperties: false });

/** The body of `GET /around`. Exactly these keys. */
const AroundSchema = Type.Object({ blocks: Type.Array(BlockSchema, { maxItems: MAX_BLOCKS }), entities: Type.Array(EntitySchema, { maxItems: MAX_ENTITIES }) }, { additionalProperties: false });

type Raw = { blocks: number; turn: { yaw: number; pitch: number }; at?: { x: number; y: number; z: number } };

const spotOf = ({ blocks, turn, at }: Raw): AroundSpot => present({ blocks, turn: { yaw: turn.yaw, pitch: turn.pitch }, heading: headingOf(turn), vertical: verticalOf(turn), at });

/** The mod's answer, with each place's heading and vertical side worked out from its turn. */
export function parseAround(raw: JsonValue): Result<Around, BadAround> {
	if (!Value.Check(AroundSchema, raw)) return Result.err(new BadAround({ message: "GET /around did not answer blocks and entities in sight" }));

	return Result.ok({
		blocks: raw.blocks.map((block) => ({ name: block.name, ...spotOf(block) })),
		entities: raw.entities.map((entity) => present({ kind: entity.kind, name: entity.name, item: entity.item, ...spotOf(entity) })),
	});
}
