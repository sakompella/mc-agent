import type { CountedCrosshair } from "../../../mcsdk/src/crosshair-target.ts";
import { present } from "../../../mcsdk/src/present.ts";
import type { JsonValue } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { Result, TaggedError } from "better-result";
import { Value } from "typebox/value";
import { Blocks, Name } from "./sight.ts";

/**
 * What the crosshair is on, from the lamo mod (ADR-0030, `mod/README.md` "Crosshair target"): the game id of the block, fluid or
 * entity under it, up to 12 blocks away how far in whole blocks, whether it is within the player's reach, and how often the block under it became
 * another one, which only the SDK's `mine` sees. Sky, or anything the frame does not draw, is `nothing`.
 */
export type Crosshair = CountedCrosshair;

class BadCrosshair extends TaggedError("BadCrosshair")<{ message: string }> {}

/** The body of `GET /crosshair`: nothing, or a name with an optional distance, reach and count, with no other key. */
const CrosshairSchema = Type.Union([
	Type.Object({ name: Type.Null() }, { additionalProperties: false }),
	Type.Object({ name: Name, blocks: Type.Optional(Blocks), in_reach: Type.Optional(Type.Boolean()), target_changes: Type.Optional(Type.Integer({ minimum: 0 })) }, { additionalProperties: false }),
]);

export function parseCrosshair(raw: JsonValue): Result<Crosshair, BadCrosshair> {
	if (!Value.Check(CrosshairSchema, raw)) return Result.err(new BadCrosshair({ message: "GET /crosshair did not answer a crosshair target" }));

	if (raw.name === null) return Result.ok({ kind: "nothing" });

	return Result.ok(present({ kind: "target", name: raw.name, blocks: raw.blocks, inReach: raw.in_reach, targetChanges: raw.target_changes }));
}
