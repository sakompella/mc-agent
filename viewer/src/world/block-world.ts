import { Vec3 } from "vec3";
import type { BlockStateDefinition, BlockStates, MesherBlock, MesherWorld, Variant } from "../../vendor/prismarine-viewer/models.js";
import type { PaletteEntry } from "../feed/wire.ts";
import { parseBlockState } from "./block-state.ts";

/** A section key as one number: chunk x and z (each within ±2^21) and section y (within ±256). */
export const sectionKey = (cx: number, sy: number, cz: number): number => ((cx + 2 ** 21) * 2 ** 22 + (cz + 2 ** 21)) * 512 + (sy + 256);

export const columnKey = (cx: number, cz: number): number => (cx + 2 ** 21) * 2 ** 22 + (cz + 2 ** 21);

/** A section's blocks: indices into its local palette of global ids, in index order `(y * 16 + z) * 16 + x`. */
export interface SectionBlocks {
	cx: number;
	sy: number;
	cz: number;
	biome: string;
	palette: Int32Array;
	indices: Uint16Array;
}

/** A palette entry as the mesher sees it, plus how the viewer draws it when the mesher cannot. */
export interface WorldBlock extends MesherBlock {
	/** Drawn as a box in the map colour: no model in the generated data, or models with no faces (chests, signs, beds, heads). */
	box: boolean;
	rgb: number;
}

const FLUIDS = new Set(["water", "lava"]);

const PLAINS = { name: "plains" };

/** The mesher reads properties as prismarine-block gives them: booleans and integers are typed, so `waterlogged: false` is falsy. */
const typedProperty = (value: string): string | number | boolean => (value === "true" ? true : value === "false" ? false : /^-?\d+$/.test(value) ? Number(value) : value);

const variantsOf = (definition: BlockStateDefinition): Variant[] => [
	...Object.values(definition.variants ?? {}).flatMap((v) => (v === undefined ? [] : Array.isArray(v) ? v : [v])),
	...(definition.multipart ?? []).flatMap((part) => (Array.isArray(part.apply) ? part.apply : [part.apply])),
];

/**
 * The world as prismarine-viewer's mesher reads it: sections by key, the feed's global palette and a biome per section.
 * As in upstream's world.js, `getBlock` returns one shared object per block state with its `position` and `biome` set for the call.
 * A position in a loaded column but in a section never sent is air; one in a column with no sections is not loaded (null).
 */
export class BlockWorld implements MesherWorld {
	minY = 0;
	height = 0;
	private readonly sections = new Map<number, SectionBlocks & { biomeName: { name: string } }>();
	private readonly columns = new Map<number, number>();
	private readonly palette = new Map<number, PaletteEntry>();
	private readonly blocks = new Map<number, WorldBlock>();
	private readonly types = new Map<string, number>();
	private readonly air: WorldBlock;

	constructor(private readonly blockStates: BlockStates) {
		this.air = this.makeBlock({ id: -1, state: "minecraft:air", solid: false, rgb: 0 });
	}

	reset(minY: number, height: number): void {
		this.minY = minY;
		this.height = height;
		this.sections.clear();
		this.columns.clear();
		this.palette.clear();
		this.blocks.clear();
	}

	addPalette(entries: readonly PaletteEntry[]): void {
		for (const e of entries) {
			this.palette.set(e.id, e);
			this.blocks.delete(e.id);
		}
	}

	setSection(section: SectionBlocks): void {
		const key = sectionKey(section.cx, section.sy, section.cz);

		if (!this.sections.has(key)) this.columns.set(columnKey(section.cx, section.cz), (this.columns.get(columnKey(section.cx, section.cz)) ?? 0) + 1);
		this.sections.set(key, { ...section, biomeName: { name: section.biome.replace(/^minecraft:/, "") } });
	}

	clearSection(cx: number, sy: number, cz: number): void {
		if (!this.sections.delete(sectionKey(cx, sy, cz))) return;

		const column = columnKey(cx, cz);
		const left = (this.columns.get(column) ?? 1) - 1;

		if (left === 0) this.columns.delete(column);
		else this.columns.set(column, left);
	}

	unloadColumn(cx: number, cz: number): void {
		for (const s of this.sections.values()) if (s.cx === cx && s.cz === cz) this.sections.delete(sectionKey(s.cx, s.sy, s.cz));
		this.columns.delete(columnKey(cx, cz));
	}

	section(cx: number, sy: number, cz: number): SectionBlocks | undefined {
		return this.sections.get(sectionKey(cx, sy, cz));
	}

	block(id: number): WorldBlock {
		const known = this.blocks.get(id);

		if (known !== undefined) return known;

		const entry = this.palette.get(id);
		const block = entry === undefined ? this.air : this.makeBlock(entry);
		this.blocks.set(id, block);

		return block;
	}

	getBlock(pos: Vec3): WorldBlock | null {
		const x = Math.floor(pos.x);
		const y = Math.floor(pos.y);
		const z = Math.floor(pos.z);

		if (y < this.minY || y >= this.minY + this.height) return null;

		const section = this.sections.get(sectionKey(x >> 4, y >> 4, z >> 4));
		let block = this.air;

		if (section !== undefined) block = this.block(section.palette[section.indices[((y & 15) * 16 + (z & 15)) * 16 + (x & 15)] ?? 0] ?? -1);
		else if (!this.columns.has(columnKey(x >> 4, z >> 4))) return null;

		block.position = new Vec3(x, y, z);
		block.biome = section?.biomeName ?? PLAINS;

		return block;
	}

	private makeBlock(entry: PaletteEntry): WorldBlock {
		const state = parseBlockState(entry.state);
		const stateName = state?.namespace === "minecraft" ? state.name : entry.state;
		// The game draws a bubble column as water.
		const bubbles = stateName === "bubble_column";
		const name = bubbles ? "water" : stateName;
		const definition = this.blockStates[name];
		const drawable = definition !== undefined && (FLUIDS.has(name) || variantsOf(definition).some((v) => v.model.elements.length > 0));
		const properties = Object.fromEntries(Object.entries(bubbles ? {} : (state?.properties ?? {})).map(([key, value]) => [key, typedProperty(value ?? "")]));
		let type = this.types.get(name);

		if (type === undefined) {
			type = this.types.size;
			this.types.set(name, type);
		}

		return {
			name,
			type,
			metadata: FLUIDS.has(name) ? Number(properties.level ?? 0) : 0,
			transparent: !entry.solid,
			isCube: entry.solid,
			position: new Vec3(0, 0, 0),
			biome: PLAINS,
			getProperties: () => properties,
			box: !drawable && entry.rgb !== 0,
			rgb: entry.rgb,
			// The mesher caches the variants it draws on the block. No variants for a block it cannot draw, so it does not fall back to missing_texture.
			variant: drawable ? undefined : [],
		};
	}
}
