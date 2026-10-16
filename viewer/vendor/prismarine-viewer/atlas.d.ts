import type { AtlasTexture } from "./models.js";

export interface TextureAtlas {
	image: Buffer;
	json: { width: number; height: number; textures: Partial<Record<string, AtlasTexture>> };
}

/** Packs every PNG in `<directory>/blocks`, plus `missing_texture.png`, into one atlas. */
export function makeTextureAtlas(mcAssets: { directory: string }): TextureAtlas;
