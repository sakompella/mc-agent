import { DIRECTIONS, type Scene, type Track } from "../wire.ts";

/** The 3D view's pure part: the scene's blocks as triangle arrays for three.js, and where a player stood at a time. */

/** The scene's blocks, five numbers a block (`Scene.blocks`). */
export const decodeBlocks = (base64: string): Int16Array => {
	const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

	return new Int16Array(bytes.buffer, 0, Math.floor(bytes.byteLength / 2));
};

/** How many textures a side the square atlas holds, one 16-pixel tile each. */
export const atlasColumns = (textures: number): number => Math.max(1, Math.ceil(Math.sqrt(textures)));

export interface Mesh {
	readonly positions: Float32Array;
	readonly uvs: Float32Array;
	readonly colors: Float32Array;
	readonly indices: Uint32Array;
}

interface Building {
	readonly positions: Array<number>;
	readonly uvs: Array<number>;
	readonly colors: Array<number>;
	readonly indices: Array<number>;
}

type Quad = Scene["models"][number]["quads"][number];

/** Adds one face of a block at `at` to `out`: its four corners, their place in the atlas of `columns` a side, and their colour, the face's light times `tint` where the face is tinted. */
const pushQuad = (out: Building, quad: Quad, at: readonly [number, number, number], tint: readonly [number, number, number], columns: number): void => {
	const [x, y, z] = at;
	const [r, g, b] = tint;
	const first = out.positions.length / 3;
	const [left, top] = [(quad.texture % columns) / columns, Math.floor(quad.texture / columns) / columns];

	for (let corner = 0; corner < 4; corner += 1) {
		out.positions.push((quad.corners[corner * 3] ?? 0) + x, (quad.corners[corner * 3 + 1] ?? 0) + y, (quad.corners[corner * 3 + 2] ?? 0) + z);
		out.uvs.push(left + (quad.uv[corner * 2] ?? 0) / columns, 1 - (top + (quad.uv[corner * 2 + 1] ?? 0) / columns));
		out.colors.push(quad.light * (quad.tint ? r : 1), quad.light * (quad.tint ? g : 1), quad.light * (quad.tint ? b : 1));
	}

	out.indices.push(first, first + 2, first + 1, first, first + 3, first + 2);
};

const SIDE = new Map(DIRECTIONS.map((dir, index) => [dir, index]));

/**
 * The faces of `blocks` (five numbers a block, as `Scene.blocks`) a viewer can see, as two meshes: opaque and cut-out faces, and see-through ones (water, glass). A face whose side
 * is closed by its neighbour is left out. Positions are in blocks from the scene's origin; each face's colour is its light times the block's tint where the face is tinted.
 */
export const meshesOf = (scene: Pick<Scene, "models" | "textures">, blocks: Int16Array): readonly [opaque: Mesh, translucent: Mesh] => {
	const columns = atlasColumns(scene.textures.length);
	const empty = (): Building => ({ positions: [], uvs: [], colors: [], indices: [] });
	const [opaque, translucent] = [empty(), empty()];

	for (let at = 0; at + 4 < blocks.length; at += 5) {
		const [x = 0, y = 0, z = 0, index = 0, open = 0] = blocks.subarray(at, at + 5);
		const model = scene.models[index];

		if (model === undefined) continue;
		const out = model.translucent ? translucent : opaque;
		const [r, g, b] = [((model.tint >> 16) & 255) / 255, ((model.tint >> 8) & 255) / 255, (model.tint & 255) / 255];

		for (const quad of model.quads) {
			if (quad.cull !== null && (open & (1 << (SIDE.get(quad.cull) ?? 0))) === 0) continue;
			pushQuad(out, quad, [x, y, z], [r, g, b], columns);
		}
	}

	const typed = (mesh: Building): Mesh => ({
		positions: Float32Array.from(mesh.positions),
		uvs: Float32Array.from(mesh.uvs),
		colors: Float32Array.from(mesh.colors),
		indices: Uint32Array.from(mesh.indices),
	});

	return [typed(opaque), typed(translucent)];
};

/** The index of the last sample at or before `at`; -1 before the first. */
export const sampleAt = (track: Track, at: number): number => {
	let [low, high] = [0, track.samples.length - 1];

	while (low <= high) {
		const middle = (low + high) >> 1;

		if ((track.samples[middle]?.at ?? 0) <= at) low = middle + 1;
		else high = middle - 1;
	}

	return high;
};

/** Blocks between two samples beyond which the player jumped (a respawn, a teleport) and its path is not drawn between them. */
const JUMP = 8;

/**
 * A path as line segments between consecutive samples, leaving out jumps, and for each sample the number of segments that end at or before it, so drawing that many draws the
 * path up to the sample.
 */
export const pathSegments = (track: Track): readonly [segments: ReadonlyArray<readonly [number, number]>, upTo: ReadonlyArray<number>] => {
	const segments: Array<readonly [number, number]> = [];
	const upTo: Array<number> = [0];

	for (let index = 1; index < track.samples.length; index += 1) {
		const [a, b] = [track.samples[index - 1], track.samples[index]];

		if (a !== undefined && b !== undefined && Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z) <= JUMP) segments.push([index - 1, index]);
		upTo.push(segments.length);
	}

	return [segments, track.samples.length === 0 ? [] : upTo];
};
