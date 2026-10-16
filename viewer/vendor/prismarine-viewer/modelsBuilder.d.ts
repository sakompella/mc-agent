import type { TextureAtlas } from "./atlas.js";
import type { BlockStates } from "./models.js";

/** Resolves every model of `blocksStates` in place, with UVs into `atlas`. Model keys have no `block/` prefix. */
export function prepareBlocksStates(
	mcAssets: { blocksStates: Partial<Record<string, unknown>>; blocksModels: Partial<Record<string, unknown>> },
	atlas: TextureAtlas,
): BlockStates;
