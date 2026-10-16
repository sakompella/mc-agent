import { getSectionGeometry, type BlockStates } from "../../vendor/prismarine-viewer/models.js";
import { BlockWorld } from "../world/block-world.ts";
import type { Meshed, ToMesher } from "./mesher-protocol.ts";

declare const self: DedicatedWorkerGlobalScope;

let world: BlockWorld | null = null;

let blockStates: BlockStates = {};

function boxesOf(w: BlockWorld, cx: number, sy: number, cz: number): Pick<Meshed, "boxes" | "boxIds"> {
	const section = w.section(cx, sy, cz);
	const boxes: number[] = [];
	const ids = new Set<number>();

	if (section === undefined) return { boxes: new Float32Array(0), boxIds: [] };

	section.indices.forEach((index, i) => {
		const id = section.palette[index] ?? -1;
		const block = w.block(id);

		if (!block.box) return;
		ids.add(id);
		boxes.push(cx * 16 + (i & 15), sy * 16 + (i >> 8), cz * 16 + ((i >> 4) & 15), ((block.rgb >> 16) & 255) / 255, ((block.rgb >> 8) & 255) / 255, (block.rgb & 255) / 255);
	});

	return { boxes: new Float32Array(boxes), boxIds: [...ids] };
}

self.onmessage = ({ data }: MessageEvent<ToMesher>) => {
	switch (data.kind) {
		case "block-states":
			blockStates = JSON.parse(new TextDecoder().decode(data.json));
			world = new BlockWorld(blockStates);
			break;
		case "reset":
			world?.reset(data.minY, data.height);
			break;
		case "palette":
			world?.addPalette(data.entries);
			break;
		case "section":
			world?.setSection(data.section);
			break;
		case "clear":
			world?.clearSection(data.cx, data.sy, data.cz);
			break;
		case "unload":
			world?.unloadColumn(data.cx, data.cz);
			break;
		case "mesh": {
			// A section cleared or unloaded after the job was queued: the page drops this result.
			if (world === null || world.section(data.cx, data.sy, data.cz) === undefined) {
				const empty = new Float32Array(0);
				self.postMessage({ kind: "meshed", key: data.key, mesh: { sx: 0, sy: 0, sz: 0, positions: empty, normals: empty, colors: empty, uvs: empty, animations: empty, indices: new Uint32Array(0) }, boxes: empty, boxIds: [] } satisfies Meshed);

				return;
			}

			const g = getSectionGeometry(data.cx * 16, data.sy * 16, data.cz * 16, world, blockStates);
			const mesh = { ...g, indices: new Uint32Array(g.indices) };
			const result: Meshed = { kind: "meshed", key: data.key, mesh, ...boxesOf(world, data.cx, data.sy, data.cz) };
			self.postMessage(result, [mesh.positions.buffer, mesh.normals.buffer, mesh.colors.buffer, mesh.uvs.buffer, mesh.animations.buffer, mesh.indices.buffer, result.boxes.buffer]);
			break;
		}
	}
};
