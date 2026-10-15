import type { JsonValue } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { Result, TaggedError } from "better-result";
import { Value } from "typebox/value";
import { Blocks, distanceText, Name } from "./sight.ts";

const ACROSS = ["far left", "left", "centre", "right", "far right"] as const;

const HEIGHT = ["high", "middle", "low"] as const;

/** Where the visible part of an entity sits on the screen: by fifths from left to right, and by thirds from top to bottom. */
export type Across = (typeof ACROSS)[number];

export type ScreenHeight = (typeof HEIGHT)[number];

/** One entity in view, by kind. `blocks` is whole blocks to its centre, or null when it is farther than the mod reports. */
export type SeenEntity = { kind: string; across: Across; height: ScreenHeight; blocks: number | null };

/** The entities the mod sees in a frame, nearest first. Empty when none is visible. */
export type Entities = readonly SeenEntity[];

export class BadEntities extends TaggedError("BadEntities")<{ message: string }> {}

/** The most entities one answer carries. */
export const MAX_ENTITIES = 8;

const EntitySchema = Type.Object(
	{ kind: Name, across: Type.Union(ACROSS.map((a) => Type.Literal(a))), height: Type.Union(HEIGHT.map((h) => Type.Literal(h))), blocks: Type.Optional(Blocks) },
	{ additionalProperties: false },
);

/** The body of `GET /entities`. Exactly this key. */
const EntitiesSchema = Type.Object({ entities: Type.Array(EntitySchema, { maxItems: MAX_ENTITIES }) }, { additionalProperties: false });

export function parseEntities(raw: JsonValue): Result<Entities, BadEntities> {
	if (!Value.Check(EntitiesSchema, raw)) return Result.err(new BadEntities({ message: "GET /entities did not answer a list of entities" }));

	return Result.ok(raw.entities.map((entity) => ({ kind: entity.kind, across: entity.across, height: entity.height, blocks: entity.blocks ?? null })));
}

/** What the entities' text block in the conversation starts with. It sits right after the picture it belongs to. */
export const ENTITIES_LABEL = "Entities in view: ";

/** The value of an "Entities in view" field: `Zombie left middle, about 6 blocks away; Cow far right low, more than 12 blocks away`, or `none`. */
export function renderEntities(entities: Entities): string {
	return entities.length === 0 ? "none" : entities.map((e) => `${e.kind} ${e.across} ${e.height}, ${distanceText(e.blocks)}`).join("; ");
}
