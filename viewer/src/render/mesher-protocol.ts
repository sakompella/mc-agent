/** Messages between the page and its mesher workers. */
import type { PaletteEntry } from "../feed/wire.ts";
import type { SectionBlocks } from "../world/block-world.ts";

export type ToMesher =
	| { kind: "block-states"; json: ArrayBuffer }
	| { kind: "reset"; minY: number; height: number }
	| { kind: "palette"; entries: PaletteEntry[] }
	| { kind: "section"; section: SectionBlocks }
	| { kind: "clear"; cx: number; sy: number; cz: number }
	| { kind: "unload"; cx: number; cz: number }
	| { kind: "mesh"; key: number; cx: number; sy: number; cz: number };

/** Geometry of one section, positions relative to its centre `(sx, sy, sz)`, as prismarine-viewer's mesher returns it. */
export interface SectionMesh {
	sx: number;
	sy: number;
	sz: number;
	positions: Float32Array;
	normals: Float32Array;
	colors: Float32Array;
	uvs: Float32Array;
	animations: Float32Array;
	indices: Uint32Array;
}

export interface Meshed {
	kind: "meshed";
	key: number;
	mesh: SectionMesh;
	/** Blocks drawn as boxes: x, y, z of the block's corner, then r, g, b in 0..1, per box. */
	boxes: Float32Array;
	/** The palette ids drawn as boxes in this section. */
	boxIds: number[];
}
