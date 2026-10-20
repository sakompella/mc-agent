import type { JsonValue } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { Result, TaggedError } from "better-result";
import { Value } from "typebox/value";
import { Blocks, distanceText, Name } from "./sight.ts";

/**
 * What the crosshair is on, from the lamo mod (ADR-0030, `mod/README.md` "Crosshair target"): the display name of the block, fluid or
 * entity under it and, up to 12 blocks away, how far in whole blocks. Past that it is the name only. Sky, or anything the frame does not
 * draw, is `nothing`.
 */
export type Crosshair = { kind: "nothing" } | { kind: "target"; name: string; blocks: number | null };

export class BadCrosshair extends TaggedError("BadCrosshair")<{ message: string }> {}

/** The body of `GET /crosshair`. Exactly one of these three, with no other key. */
const CrosshairSchema = Type.Union([
	Type.Object({ name: Type.Null() }, { additionalProperties: false }),
	Type.Object({ name: Name }, { additionalProperties: false }),
	Type.Object({ name: Name, blocks: Blocks }, { additionalProperties: false }),
]);

export function parseCrosshair(raw: JsonValue): Result<Crosshair, BadCrosshair> {
	if (!Value.Check(CrosshairSchema, raw)) return Result.err(new BadCrosshair({ message: "GET /crosshair did not answer a crosshair target" }));

	if (raw.name === null) return Result.ok({ kind: "nothing" });

	return Result.ok({ kind: "target", name: raw.name, blocks: "blocks" in raw ? raw.blocks : null });
}

/** What the crosshair's text block in the conversation starts with. It sits right after the picture it belongs to. */
export const CROSSHAIR_LABEL = "Crosshair: ";

/** The value of a "Crosshair" field: `Stone, about 4 blocks away`, `Stone, more than 12 blocks away` or `nothing`. */
export function renderCrosshair(crosshair: Crosshair): string {
	return crosshair.kind === "nothing" ? "nothing" : `${crosshair.name}, ${distanceText(crosshair.blocks)}`;
}
