import { headingOf, verticalOf } from "../../../mcsdk/src/around.ts";
import type { Around, AroundBlock, AroundEntity, AroundSpot, HeightGrid, NearCell, VisibleSurface } from "../../../mcsdk/src/public.ts";
import type { Crosshair } from "../../src/bridge/crosshair.ts";
import type { GroveBlock, Mob } from "./world.ts";

/** The eye's height above the feet and the reach for blocks: the game's. */
const EYE = 1.62;

export const REACH = 4.5;

/** The most blocks away an attack reaches a mob. */
export const MOB_REACH = 3;

const HALF_FOV = 35;

const degrees = (radians: number): number => (radians * 180) / Math.PI;

const wrap = (angle: number): number => ((((angle + 180) % 360) + 360) % 360) - 180;

/** The levels a column has, from its `floor` (0 for one that stands on the ground; 1 for leaves at head height with the ground free below) up to its `height`. */
export const levelsOf = (block: GroveBlock): number[] => Array.from({ length: block.height - (block.floor ?? 0) }, (_, level) => (block.floor ?? 0) + level);

const MOB_HEIGHT = 1.8;

/** What the camera's ray meets in the grove: the column, how far along the ray (to its near face), and the height the ray reaches it at. */
export type RayHit = { block: GroveBlock; along: number; reach: number; level: number };

/** Where the player's feet are and where the camera points, and the grove and its mobs around: what the camera's reads are drawn from. */
export type Sight = { grove: readonly GroveBlock[] | null; mobs: readonly Mob[]; feet: { x: number; y: number; z: number }; yaw: number; pitch: number };

/**
 * The height grid the mod reports, its rows showing nothing and its near ground from the grove: the feet's column and three along each way the move keys walk. A barrier named `water` or `lava` is a pool
 * of it a block deep; every other column is level ground.
 */
export const heightGridOf = (sight: Sight): HeightGrid => {
	const yaw = (sight.yaw * Math.PI) / 180;

	const cell = (x: number, z: number): NearCell => {
		const pool = (sight.grove ?? []).find((block) => block.barrier === true && Math.abs(x - block.x) < 0.5 && Math.abs(z - block.z) < 0.5);

		return pool?.name === "water" || pool?.name === "lava" ? { ground: "-1", fluid: pool.name } : { ground: "0" };
	};

	const way = (turn: number): NearCell[] => [1, 2, 3].map((ahead) => cell(sight.feet.x - Math.sin(yaw + turn) * ahead, sight.feet.z + Math.cos(yaw + turn) * ahead));

	return {
		turn: "grid lined up with your view",
		rows: Array.from({ length: 5 }, () => ["?", "?", "?", "?", "?"]),
		near: { here: cell(sight.feet.x, sight.feet.z), forward: way(0), back: way(Math.PI), left: way(-Math.PI / 2), right: way(Math.PI / 2) },
	};
};

/** What the camera's ray meets in the grove: the nearest column it passes through at the height the pitch gives it. */
export const rayOf = (sight: Sight): RayHit | null => {
	const yaw = (sight.yaw * Math.PI) / 180;
	const rise = Math.tan((sight.pitch * Math.PI) / 180);
	let nearest: RayHit | null = null;

	for (const block of (sight.grove ?? []).filter((each) => each.barrier !== true)) {
		const dx = block.x - sight.feet.x;
		const dz = block.z - sight.feet.z;
		const along = -dx * Math.sin(yaw) + dz * Math.cos(yaw);
		const across = dx * Math.cos(yaw) + dz * Math.sin(yaw);
		const face = Math.max(0, along - 0.5);
		const height = EYE - face * rise;

		if (
			along < 0.3 ||
			Math.abs(across) > 0.5 ||
			height < (block.floor ?? 0) ||
			height >= block.height ||
			block.broken?.includes(Math.floor(height)) === true ||
			(nearest !== null && nearest.along <= along)
		)
			continue;
		nearest = { block, along, reach: Math.hypot(face, EYE - height), level: Math.floor(height) };
	}

	return nearest;
};

/** What the camera's ray meets among the mobs: the nearest one within the height of a mob, and how far along the ray it is. */
export const mobRayOf = (sight: Sight): { mob: Mob; along: number } | null => {
	const yaw = (sight.yaw * Math.PI) / 180;
	const rise = Math.tan((sight.pitch * Math.PI) / 180);
	let nearest: { mob: Mob; along: number } | null = null;

	for (const mob of sight.mobs) {
		const dx = mob.x - sight.feet.x;
		const dz = mob.z - sight.feet.z;
		const along = -dx * Math.sin(yaw) + dz * Math.cos(yaw);
		const across = dx * Math.cos(yaw) + dz * Math.sin(yaw);
		const height = EYE - Math.max(0, along - 0.4) * rise;

		if (along < 0.3 || Math.abs(across) > 0.4 || height < 0 || height > MOB_HEIGHT || (nearest !== null && nearest.along <= along)) continue;
		nearest = { mob, along };
	}

	return nearest;
};

/** What is in sight in every direction as the mod's around read gives it: the grove's columns and the mobs, nearest first, three places of one id at least 3 blocks apart, each with the turn that puts the crosshair on it. */
export const aroundOf = (sight: Sight): Around => {
	const spot = (x: number, z: number, middle: number) => {
		const dx = x - sight.feet.x;
		const dz = z - sight.feet.z;
		const flat = Math.hypot(dx, dz);
		const turn = { yaw: Math.round(wrap(degrees(Math.atan2(-dx, dz)) - sight.yaw)), pitch: Math.round(degrees(Math.atan2(EYE - middle, flat)) - sight.pitch) };
		const spotted: AroundSpot = { blocks: Math.round(Math.hypot(flat, EYE - middle) * 10) / 10, turn, heading: headingOf(turn) };
		const vertical = verticalOf(turn);

		if (vertical !== undefined) spotted.vertical = vertical;

		return spotted;
	};

	const away = (x: number, z: number) => Math.hypot(x - sight.feet.x, z - sight.feet.z);
	const placed: { x: number; z: number; block: AroundBlock }[] = [];

	for (const column of (sight.grove ?? []).filter((each) => each.barrier !== true).toSorted((a, b) => away(a.x, a.z) - away(b.x, b.z))) {
		const standing = levelsOf(column).filter((level) => column.broken?.includes(level) !== true);
		const same = placed.filter((each) => each.block.name === column.name);

		if (standing.length === 0 || same.length >= 3 || same.some((each) => Math.hypot(each.x - column.x, each.z - column.z) < 3)) continue;
		placed.push({ x: column.x, z: column.z, block: { name: column.name, ...spot(column.x, column.z, standing.reduce((sum, level) => sum + level, 0) / standing.length + 0.5) } });
	}

	const entities: AroundEntity[] = sight.mobs.map((mob) => ({ kind: mob.kind, ...spot(mob.x, mob.z, MOB_HEIGHT / 2) })).toSorted((a, b) => a.blocks - b.blocks);

	return { blocks: placed.map(({ block }) => block).toSorted((a, b) => a.blocks - b.blocks), entities };
};

/** The columns in view as the mod's surfaces read gives them: those within the field of view and not behind a nearer column, with the turn that centres each one. */
export const visibleSurfacesOf = (sight: Sight, frame: { width: number; height: number }): VisibleSurface[] => {
	const yaw = (sight.yaw * Math.PI) / 180;

	const placed = (sight.grove ?? [])
		.filter((each) => each.barrier !== true)
		.map((block) => {
			const dx = block.x - sight.feet.x;
			const dz = block.z - sight.feet.z;

			return { block, along: -dx * Math.sin(yaw) + dz * Math.cos(yaw), across: dx * Math.cos(yaw) + dz * Math.sin(yaw), bearing: degrees(Math.atan2(-dx, dz)) };
		});

	return placed.flatMap(({ block, along, across, bearing }) => {
		const turnYaw = wrap(bearing - sight.yaw);
		const hidden = placed.some((other) => other.along < along && other.along > 0.3 && Math.abs(other.across - (across * other.along) / along) < 0.55);

		if (along < 0.6 || Math.abs(turnYaw) > HALF_FOV || along > 40 || hidden) return [];
		const face = Math.max(0.2, along - 0.5);
		const cells = Math.max(1, Math.min(576, Math.round(240 / (face + 1))));
		const centre = frame.width / 2 + (turnYaw / HALF_FOV) * (frame.width / 2);
		const half = Math.max(2, Math.round(cells / 2));
		const standing = levelsOf(block).filter((level) => block.broken?.includes(level) !== true);
		const middle = standing.length === 0 ? 0 : standing.reduce((sum, level) => sum + level, 0) / standing.length + 0.5;
		const reach = Math.hypot(face, EYE - middle);

		const surface: VisibleSurface = {
			name: block.name,
			box: {
				left: Math.max(0, Math.round(centre) - half),
				top: Math.round(frame.height / 2) - half,
				right: Math.min(frame.width, Math.round(centre) + half),
				bottom: Math.round(frame.height / 2) + half,
			},
			cells,
			turn: { yaw: Math.round(turnYaw), pitch: Math.round(degrees(Math.atan((EYE - middle) / face)) - sight.pitch) },
		};

		if (reach <= 12) surface.blocks = Math.round(reach);

		return [surface];
	});
};

/** What the crosshair meets in a grove: the nearer of the column and the mob the camera's ray passes through, or nothing. */
export const groveCrosshairOf = (sight: Sight): Crosshair => {
	const hit = rayOf(sight);
	const mob = mobRayOf(sight);

	if (mob !== null && (hit === null || mob.along < hit.along)) {
		const target: Crosshair = { kind: "target", name: mob.mob.kind, inReach: mob.along <= MOB_REACH };

		if (mob.along <= 12) target.blocks = Math.round(mob.along);

		return target;
	}

	if (hit === null) return { kind: "nothing" };
	const target: Crosshair = { kind: "target", name: hit.block.name, inReach: hit.reach <= REACH };

	if (hit.reach <= 12) target.blocks = Math.round(hit.reach);

	return target;
};
