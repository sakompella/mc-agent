import { Type } from "@earendil-works/pi-ai";

/** How far the mod reports a distance: past it a block or entity gets a name and no number (ADR-0030). */
const MAX_BLOCKS = 12;

/**
 * What a block, fluid, item or entity may be called on the wire: its game id without the `minecraft:` namespace (`iron_ore`, `oak_log`, `zombie`). Lower-case
 * letters, digits and underscores, starting with a letter: the vanilla ids (`music_disc_5` has a digit); a coordinate or count has no room beside them.
 */
const NAME_PATTERN = "^[a-z][a-z0-9_]{0,47}$";

export const Name = Type.String({ pattern: NAME_PATTERN });

/** A distance in whole blocks, as the mod rounds it. */
export const Blocks = Type.Integer({ minimum: 1, maximum: MAX_BLOCKS });
