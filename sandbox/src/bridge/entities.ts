import type { SeenEntity } from "../../../mcsdk/src/public.ts";
import { present } from "../../../mcsdk/src/present.ts";
import type { JsonValue } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { Result, TaggedError } from "better-result";
import { Value } from "typebox/value";
import { Blocks, Name } from "./sight.ts";

/** A frame's size in pixels, as the mod's `X-Frame-Width` and `X-Frame-Height` give it. */
export type FrameSize = { width: number; height: number };

/** A rectangle of the frame in whole pixels from its top left: columns `left` to `right - 1` and rows `top` to `bottom - 1`. */
export type PixelBox = { left: number; top: number; right: number; bottom: number };

/** The entities the mod sees in a frame, the largest box first. Empty when none is visible. */
export type Entities = readonly SeenEntity[];

class BadEntities extends TaggedError("BadEntities")<{ message: string }> {}

/** The most entities one answer carries. */
export const MAX_ENTITIES = 8;

const Fraction = Type.Number({ minimum: 0, maximum: 1 });

/** The mod's box: fractions of the frame's width and height from its top left. */
const BoxSchema = Type.Object({ left: Fraction, top: Fraction, right: Fraction, bottom: Fraction }, { additionalProperties: false });

/** Another player's profile name, as its name tag shows it. */
const PlayerName = Type.String({ pattern: "^[A-Za-z0-9_]{1,16}$" });

const EntitySchema = Type.Object({ kind: Name, box: BoxSchema, item: Type.Optional(Name), blocks: Type.Optional(Blocks), name: Type.Optional(PlayerName) }, { additionalProperties: false });

/** The body of `GET /entities`. Exactly this key. */
const EntitiesSchema = Type.Object({ entities: Type.Array(EntitySchema, { maxItems: MAX_ENTITIES }) }, { additionalProperties: false });

/** The whole pixels of a frame `size` pixels across that the fractions `from` to `to` cover: at least one, and none outside the frame. */
const pixelSpan = (from: number, to: number, size: number): [number, number] => {
	const first = Math.min(Math.floor(from * size), size - 1);

	return [first, Math.max(Math.ceil(to * size), first + 1)];
};

/** A box of the mod's, in fractions of the frame, as whole pixels of `frame`. */
export const pixelBox = (box: { left: number; top: number; right: number; bottom: number }, frame: FrameSize): PixelBox => {
	const [left, right] = pixelSpan(box.left, box.right, frame.width);
	const [top, bottom] = pixelSpan(box.top, box.bottom, frame.height);

	return { left, top, right, bottom };
};

/** The mod's answer, with each box in whole pixels of the frame it was read for. */
export function parseEntities(raw: JsonValue, frame: FrameSize): Result<Entities, BadEntities> {
	if (!Value.Check(EntitiesSchema, raw) || raw.entities.some(({ box }) => box.left > box.right || box.top > box.bottom)) {
		return Result.err(new BadEntities({ message: "GET /entities did not answer a list of entities" }));
	}

	return Result.ok(raw.entities.map(({ kind, box, item, blocks, name }) => present({ kind, box: pixelBox(box, frame), item, blocks, name })));
}
