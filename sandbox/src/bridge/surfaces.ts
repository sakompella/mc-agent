import type { VisibleSurface } from "../../../mcsdk/src/public.ts";
import { present } from "../../../mcsdk/src/present.ts";
import type { JsonValue } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { Result, TaggedError } from "better-result";
import { Value } from "typebox/value";
import { type FrameSize, pixelBox } from "./entities.ts";
import { Blocks, Name } from "./sight.ts";

/** The block and fluid surfaces the mod names in a frame, the most cells first (`mod/README.md`, "Visible surfaces"). Empty when none is legible. */
export type Surfaces = readonly VisibleSurface[];

class BadSurfaces extends TaggedError("BadSurfaces")<{ message: string }> {}

/** The most patches one answer carries, and the cells of the mod's grid. */
const MAX_SURFACES = 16;

const CELLS = 576;

const Fraction = Type.Number({ minimum: 0, maximum: 1 });

const BoxSchema = Type.Object({ left: Fraction, top: Fraction, right: Fraction, bottom: Fraction }, { additionalProperties: false });

const Degrees = Type.Integer({ minimum: -180, maximum: 180 });

const SurfaceSchema = Type.Object(
	{
		name: Name,
		box: BoxSchema,
		cells: Type.Integer({ minimum: 1, maximum: CELLS }),
		turn: Type.Object({ yaw: Degrees, pitch: Degrees }, { additionalProperties: false }),
		blocks: Type.Optional(Blocks),
	},
	{ additionalProperties: false },
);

/** The body of `GET /visible-surfaces`. Exactly this key. */
const SurfacesSchema = Type.Object({ surfaces: Type.Array(SurfaceSchema, { maxItems: MAX_SURFACES }) }, { additionalProperties: false });

/** The mod's answer, with each box in whole pixels of the frame it was read for, as the entities read gives its boxes. */
export function parseSurfaces(raw: JsonValue, frame: FrameSize): Result<Surfaces, BadSurfaces> {
	if (!Value.Check(SurfacesSchema, raw) || raw.surfaces.some(({ box }) => box.left > box.right || box.top > box.bottom)) {
		return Result.err(new BadSurfaces({ message: "GET /visible-surfaces did not answer a list of surfaces" }));
	}

	return Result.ok(raw.surfaces.map(({ name, box, cells, turn, blocks }) => present({ name, box: pixelBox(box, frame), cells, turn: { yaw: turn.yaw, pitch: turn.pitch }, blocks })));
}
