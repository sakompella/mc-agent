import type { Crosshair } from "../../../mcsdk/src/public.ts";
import { present } from "../../../mcsdk/src/present.ts";
import type { JsonValue } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { Result, TaggedError } from "better-result";
import { Value } from "typebox/value";
import { Blocks, Name } from "./sight.ts";

/**
 * What the crosshair is on, from the lamo mod (ADR-0030, `mod/README.md` "Crosshair target"): the game id of the block, fluid or
 * entity under it, up to 12 blocks away how far in whole blocks, and whether it is within the player's reach. Sky, or anything the frame
 * does not draw, is `nothing`.
 */
export type { Crosshair } from "../../../mcsdk/src/public.ts";

class BadCrosshair extends TaggedError("BadCrosshair")<{ message: string }> {}

/** The body of `GET /crosshair`: nothing, or a name with an optional distance and reach, with no other key. */
const CrosshairSchema = Type.Union([
	Type.Object({ name: Type.Null() }, { additionalProperties: false }),
	Type.Object({ name: Name, blocks: Type.Optional(Blocks), in_reach: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
]);

export function parseCrosshair(raw: JsonValue): Result<Crosshair, BadCrosshair> {
	if (!Value.Check(CrosshairSchema, raw)) return Result.err(new BadCrosshair({ message: "GET /crosshair did not answer a crosshair target" }));

	if (raw.name === null) return Result.ok({ kind: "nothing" });

	return Result.ok(present({ kind: "target", name: raw.name, blocks: raw.blocks, inReach: raw.in_reach }));
}
