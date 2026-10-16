import type { Vec3 } from "vec3";

export interface AtlasTexture {
	u: number;
	v: number;
	su: number;
	sv: number;
	frames?: number;
	frametime?: number;
	framestep?: number;
}

export interface ModelFace {
	texture: AtlasTexture;
	cullface?: string;
	tintindex?: number;
	rotation?: number;
}

export interface ModelElement {
	from: [number, number, number];
	to: [number, number, number];
	faces: Partial<Record<"up" | "down" | "north" | "south" | "east" | "west", ModelFace>>;
}

export interface ResolvedModel {
	textures: Partial<Record<string, AtlasTexture>>;
	elements: ModelElement[];
	ao: boolean;
}

export interface Variant {
	model: ResolvedModel;
	x?: number;
	y?: number;
	uvlock?: boolean;
}

export interface BlockStateDefinition {
	variants?: Partial<Record<string, Variant | Variant[]>>;
	multipart?: { when?: unknown; apply: Variant | Variant[] }[];
}

/** Block state name (no namespace) to its resolved definition, as written by `prepareBlocksStates`. */
export type BlockStates = Partial<Record<string, BlockStateDefinition>>;

/** What `getSectionGeometry` reads from a block. The mesher caches `variant` on the object. */
export interface MesherBlock {
	name: string;
	type: number;
	metadata: number;
	transparent: boolean;
	isCube: boolean;
	position: Vec3;
	biome: { name: string };
	variant?: Variant[];
	getProperties(): Partial<Record<string, string | number | boolean>>;
}

export interface MesherWorld {
	minY: number;
	getBlock(pos: Vec3): MesherBlock | null;
}

/** Positions are relative to the section centre `(sx, sy, sz)`, which the result carries. */
export interface SectionGeometry {
	sx: number;
	sy: number;
	sz: number;
	positions: Float32Array;
	normals: Float32Array;
	colors: Float32Array;
	uvs: Float32Array;
	animations: Float32Array;
	indices: number[];
}

export function getSectionGeometry(sx: number, sy: number, sz: number, world: MesherWorld, blocksStates: BlockStates): SectionGeometry;
