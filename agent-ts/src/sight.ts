import { Type } from "@earendil-works/pi-ai";

/** How far the mod reports a distance: past it a block or entity gets a name and no number (ADR-0001). */
export const MAX_BLOCKS = 12;

/**
 * What a block, fluid or entity may be called on the wire: its English display name. Letters, spaces, apostrophes and hyphens only, so no
 * digit, and so no coordinate or count, can ride along in a name.
 */
export const NAME_PATTERN = "^[A-Za-z][A-Za-z '-]{0,47}$";

export const Name = Type.String({ pattern: NAME_PATTERN });

/** A distance in whole blocks, as the mod rounds it. */
export const Blocks = Type.Integer({ minimum: 1, maximum: MAX_BLOCKS });

/** The distance as the model reads it. Null is farther than the mod reports. */
export const distanceText = (blocks: number | null): string => (blocks === null ? `more than ${MAX_BLOCKS} blocks away` : `about ${blocks} ${blocks === 1 ? "block" : "blocks"} away`);
