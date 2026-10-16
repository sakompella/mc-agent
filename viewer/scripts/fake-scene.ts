/**
 * A test scene for the fake feed, built from the generated block data: every blockstate on a floor, a row of non-default states,
 * biome-tinted plants, fluids at each level, blocks the mesher cannot draw, moving entities and a moving pose.
 */
import type { BlockStates } from "../vendor/prismarine-viewer/models.js";
import type { EntityRecord, EntityTypeName, FeedMessage, PaletteEntry } from "../src/feed/wire.ts";
import { packSection, SECTION_BLOCKS } from "../src/feed/packing.ts";

export const FLOOR_Y = 63;

export const MIN_Y = -64;

export const HEIGHT = 384;

/** Where things are, for the screenshot script. Grid: every blockstate, two blocks apart. */
export const LAYOUT = {
	grid: { x: 0, z: 0, columns: 36 },
	nonDefault: { x: 2, z: -12 },
	fluids: { x: 2, z: -6 },
	fallback: { x: 30, z: -12 },
	tint: { z: -26 },
	tintBiomes: ["minecraft:plains", "minecraft:swamp", "minecraft:desert", "minecraft:jungle"],
	lamo: { x: 24, z: -4, radius: 5 },
} as const;

export interface Scene {
	palette: PaletteEntry[];
	sections: Map<string, { cx: number; sy: number; cz: number; biome: string; ids: Uint32Array }>;
}

const hash = (text: string): number => {
	let h = 2166136261;

	for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);

	return h >>> 0;
};

/** The first variant's properties, which is the state the mesher draws for a bare name anyway. */
function firstVariantState(name: string, blockStates: BlockStates): string {
	const key = Object.keys(blockStates[name]?.variants ?? {})[0] ?? "";

	return key === "" || key === "normal" ? `minecraft:${name}` : `minecraft:${name}[${key}]`;
}

/** A stand-in for the mod's `isSolidRender`: one full-block element, and not a see-through family. */
function looksSolid(name: string, blockStates: BlockStates): boolean {
	const variant = blockStates[name]?.variants?.[Object.keys(blockStates[name]?.variants ?? {})[0] ?? ""];
	const model = (Array.isArray(variant) ? variant[0] : variant)?.model;
	const element = model?.elements.length === 1 ? model.elements[0] : undefined;
	const full = element !== undefined && element.from.every((v) => v === 0) && element.to.every((v) => v === 16);

	return full && !/glass|leaves|ice|slime|honey|spawner|barrier|mangrove_roots|light|structure_void/.test(name);
}

class SceneBuilder {
	readonly palette: PaletteEntry[] = [];
	readonly sections: Scene["sections"] = new Map();
	private readonly ids = new Map<string, number>();
	private readonly biomes = new Map<string, string>();

	constructor(private readonly blockStates: BlockStates) {
		this.id("minecraft:air");
	}

	id(state: string, rgb?: number): number {
		const known = this.ids.get(state);

		if (known !== undefined) return known;

		const id = this.palette.length;
		const name = state.replace(/^minecraft:/, "").replace(/\[.*$/, "");
		this.ids.set(state, id);
		this.palette.push({ id, state, solid: looksSolid(name, this.blockStates), rgb: rgb ?? (name === "air" ? 0 : hash(name) & 0xffffff) });

		return id;
	}

	biome(cx: number, cz: number, biome: string): void {
		this.biomes.set(`${cx},${cz}`, biome);
	}

	set(x: number, y: number, z: number, state: string, rgb?: number): void {
		const [cx, sy, cz] = [x >> 4, y >> 4, z >> 4];
		const key = `${cx},${sy},${cz}`;
		let section = this.sections.get(key);

		if (section === undefined) {
			section = { cx, sy, cz, biome: this.biomes.get(`${cx},${cz}`) ?? "minecraft:plains", ids: new Uint32Array(SECTION_BLOCKS) };
			this.sections.set(key, section);
		}

		section.ids[((y & 15) * 16 + (z & 15)) * 16 + (x & 15)] = this.id(state, rgb);
	}
}

export function buildScene(blockStates: BlockStates): Scene {
	const b = new SceneBuilder(blockStates);
	const y = FLOOR_Y + 1;

	const names = Object.keys(blockStates)
		.filter((n) => n !== "missing_texture")
		.toSorted();

	const rows = Math.ceil(names.length / LAYOUT.grid.columns);

	LAYOUT.tintBiomes.forEach((biome, i) => b.biome(i, LAYOUT.tint.z >> 4, biome));

	for (let x = -16; x < LAYOUT.grid.columns * 2 + 8; x++) for (let z = -32; z < rows * 2 + 8; z++) b.set(x, FLOOR_Y, z, "minecraft:smooth_stone");

	names.forEach((name, i) => b.set(LAYOUT.grid.x + (i % LAYOUT.grid.columns) * 2, y, LAYOUT.grid.z + Math.floor(i / LAYOUT.grid.columns) * 2, firstVariantState(name, blockStates)));

	const { x: sx, z: sz } = LAYOUT.nonDefault;
	const facings = ["north", "east", "south", "west"];
	facings.forEach((facing, i) => {
		b.set(sx + i * 2, y, sz, `minecraft:oak_stairs[facing=${facing},half=bottom,shape=straight,waterlogged=false]`);
		b.set(sx + i * 2, y, sz + 2, `minecraft:oak_stairs[facing=${facing},half=top,shape=straight,waterlogged=false]`);
		b.set(sx + i * 2, y, sz + 4, `minecraft:stone_brick_stairs[facing=${facing},half=bottom,shape=${["inner_left", "outer_right", "inner_right", "outer_left"][i]},waterlogged=false]`);
	});
	["bottom", "top", "double"].forEach((type, i) => b.set(sx + 10 + i * 2, y, sz, `minecraft:stone_slab[type=${type},waterlogged=false]`));
	["north", "east", "south", "west"].forEach((facing, i) => b.set(sx + 10 + i * 2, y, sz + 2, `minecraft:furnace[facing=${facing},lit=${i % 2 === 0}]`));

	const { x: fx, z: fz } = LAYOUT.fluids;

	for (let level = 0; level < 8; level++) {
		for (const [dz, fluid] of [
			[0, "water"],
			[3, "lava"],
		] as const) {
			for (const dx of [-1, 1]) b.set(fx + level * 2 + dx, y, fz + dz, "minecraft:stone_bricks");
			b.set(fx + level * 2, y, fz + dz, `minecraft:${fluid}[level=${level}]`);
		}
	}

	["oak_fence[east=false,north=false,south=false,waterlogged=false,west=false]", "oak_stairs[facing=east,half=bottom,shape=straight,waterlogged=false]", "stone_slab[type=bottom,waterlogged=false]", "oak_leaves[distance=7,persistent=true,waterlogged=false]"].forEach((beside, i) => {
		b.set(fx + i * 3, y, fz - 2, "minecraft:water[level=0]");
		b.set(fx + i * 3 + 1, y, fz - 2, `minecraft:${beside}`);
	});

	const fallback = [
		["minecraft:chest[facing=north,type=single,waterlogged=false]", 0x8f7748],
		["minecraft:oak_sign[rotation=0,waterlogged=false]", 0x8f7748],
		["minecraft:red_bed[facing=north,occupied=false,part=foot]", 0x993333],
		["minecraft:player_head[powered=false,rotation=0]", 0x191919],
		["minecraft:shulker_box[facing=up]", 0x7f3fb2],
		["minecraft:decorated_pot[cracked=false,facing=north,waterlogged=false]", 0x9f5224],
		["minecraft:not_a_block", 0xff00ff],
		["lamo:mystery_block[glow=true]", 0x00ffff],
	] as const;

	fallback.forEach(([state, rgb], i) => b.set(LAYOUT.fallback.x + (i % 4) * 2, y, LAYOUT.fallback.z + Math.floor(i / 4) * 2, state, rgb));

	LAYOUT.tintBiomes.forEach((_, i) => {
		const x0 = i * 16 + 2;

		for (let dx = 0; dx < 12; dx++) b.set(x0 + dx, FLOOR_Y, LAYOUT.tint.z, "minecraft:grass_block[snowy=false]");

		for (let dx = 0; dx < 4; dx++) b.set(x0 + dx, y, LAYOUT.tint.z, "minecraft:short_grass");

		for (let dx = 4; dx < 8; dx++) b.set(x0 + dx, y, LAYOUT.tint.z, "minecraft:oak_leaves[distance=7,persistent=true,waterlogged=false]");

		for (let dx = 8; dx < 10; dx++) b.set(x0 + dx, y, LAYOUT.tint.z, "minecraft:birch_leaves[distance=7,persistent=true,waterlogged=false]");

		for (let dx = 0; dx < 12; dx++) b.set(x0 + dx, FLOOR_Y, LAYOUT.tint.z + 2, "minecraft:water[level=0]");
	});

	return { palette: b.palette, sections: b.sections };
}

export function sectionMessages(scene: Scene, near: { x: number; z: number }): FeedMessage[] {
	const distance = (s: { cx: number; cz: number }): number => (s.cx * 16 + 8 - near.x) ** 2 + (s.cz * 16 + 8 - near.z) ** 2;

	return [...scene.sections.values()].toSorted((a, b) => distance(a) - distance(b)).map((s) => ({ kind: "section", cx: s.cx, sy: s.sy, cz: s.cz, biome: s.biome, ...packSection(s.ids) }));
}

export const ENTITY_TYPES: EntityTypeName[] = ["minecraft:zombie", "minecraft:cow", "minecraft:item", "minecraft:villager"].map((name, index) => ({ index, name }));

/** Entities at time `t` seconds: a zombie on a circle, a cow pacing a line, an item spinning in place and a still villager. */
export function entitiesAt(t: number): EntityRecord[] {
	const y = FLOOR_Y + 1;
	const f = Math.fround;

	return [
		{ id: 101, type: 0, x: f(12 + 3 * Math.cos(t / 2)), y, z: f(-4 + 3 * Math.sin(t / 2)), yaw: f(((t / 2) * 180) / Math.PI), pitch: 0 },
		{ id: 102, type: 1, x: f(34 + 4 * Math.sin(t / 3)), y, z: -4, yaw: 90, pitch: 0 },
		{ id: 103, type: 2, x: 20.5, y, z: -2.5, yaw: f((t * 90) % 360), pitch: 0 },
		{ id: 104, type: 3, x: 28.5, y, z: 2.5, yaw: 180, pitch: 0 },
	];
}

/** lamo walks a circle facing along it, looking slowly up and down. */
export function poseAt(t: number): Extract<FeedMessage, { kind: "pose" }> {
	const a = t / 4;
	const { x, z, radius } = LAYOUT.lamo;
	const yaw = (((a * 180) / Math.PI + 360) % 360) - 180;

	return { kind: "pose", x: x + radius * Math.cos(a), y: FLOOR_Y + 1, z: z + radius * Math.sin(a), yaw: Math.fround(yaw), pitch: Math.fround(20 * Math.sin(t / 3)) };
}
