import { Type } from "@earendil-works/pi-ai";

/** How far the mod reports a distance: past it a block or entity gets a name and no number (ADR-0030). */
const MAX_BLOCKS = 12;

/**
 * What a block, fluid or entity may be called on the wire: its English display name. Letters, spaces, apostrophes and hyphens only, so no
 * digit, and so no coordinate or count, can ride along in a name.
 */
const NAME_PATTERN = "^[A-Za-z][A-Za-z '-]{0,47}$";

export const Name = Type.String({ pattern: NAME_PATTERN });

/** A distance in whole blocks, as the mod rounds it. */
export const Blocks = Type.Integer({ minimum: 1, maximum: MAX_BLOCKS });
