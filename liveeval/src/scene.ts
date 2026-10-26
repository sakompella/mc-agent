import { Effect, Schema } from "effect";
import type { DrawRandom } from "./draw-random.ts";
import { drawRandomForRevision, type RevisionDrawnByPython } from "./draw-revision.ts";
import { round } from "./python-numbers.ts";
import { pythonFloat } from "./run-record.ts";

/** Every block a scene touches: x0 y0 z0 x1 y1 z1. The evaluator saves and restores this box, and every scene digest depends on it. */
export const ARENA_BOX = [880, 76, 90, 920, 84, 140] as const;

export const FLOOR_Y = ARENA_BOX[1];

const BOX_MARGIN = 2;

const PLATFORM_MARGIN = 1;

/** The box corner, which no placement reaches: the player waits here while a scene is built. */
export const PARK_CELL = [ARENA_BOX[0], ARENA_BOX[2]] as const;

/** A drop of 4 cannot be climbed back (a jump clears 1.25) and costs half a heart. */
const PLATFORM_HEIGHT = 4;

const START_PITCH = 5;

const START_HAZARD_CLEARANCE = 1.5;

/** A path ends on a safe cell this close to the gold's centre; the reach task's "reached" is 2.5. */
const GOAL_RADIUS = 2.0;

const DEG_TO_RAD = Math.PI / 180;

const RAD_TO_DEG = 180 / Math.PI;

/** About 61 degrees to each side: the client's 90 degree vertical field of view at 16:9. */
export const VIEW_HALF_ANGLE = Math.atan(Math.tan(45 * DEG_TO_RAD) * (16 / 9)) * RAD_TO_DEG;

const MAX_DRAWS = 200;

export const FAMILIES = ["cliff_ledge", "early_game"] as const;

export type Family = (typeof FAMILIES)[number];

/** The revision TypeScript draws each family at; Python drew the ones before (`draw-revision.ts`). */
export const FAMILY_REVISION = { cliff_ledge: 1, early_game: 1 } as const satisfies Record<Family, number>;

/** A pit's far row is a 1-high ledge: walking off a drop of 2 costs nothing, and a jump cannot climb it. */
const STEP_HEIGHT = 1;

const LEDGE_PIT_DEPTH = 2;

const GROUND_AROUND_PIT = 5;

const TREE_SPAN = 5;

const TREE_LOGS = [4, 6] as const;

const TREE_COUNTS = [2, 3] as const;

const TREE_NEAR = [4.0, 9.5] as const;

const OUTCROP_HEIGHTS = [2, 3] as const;

const OUTCROP_NEAR = [8.0, 15.0] as const;

/** Never decays, so the scene does not change by itself during a run. */
const LEAVES = "oak_leaves[persistent=true]";

/** Block cells x0..x1 and z0..z1, both ends included. */
export const Rect = Schema.Struct({ x0: Schema.Int, z0: Schema.Int, x1: Schema.Int, z1: Schema.Int });

export type Rect = typeof Rect.Type;

export const Kind = Schema.Literals(["platform", "pit", "gold", "tree", "outcrop"]);

export type Kind = typeof Kind.Type;

/** A platform or outcrop is `height` blocks high, a pit `height` deep, a tree `height` logs. */
export const Block = Schema.Struct({ kind: Kind, rect: Rect, height: Schema.Int });

export type Block = typeof Block.Type;

export const Yaw = Schema.Literals([0, 90, 180, 270]);

export type Yaw = typeof Yaw.Type;

/** Feet at `y`, which is whole: the ground of the box. Yaw 0 faces +z and 90 faces -x. */
export const Pose = Schema.Struct({ x: Schema.Number, y: Schema.Int, z: Schema.Number, yaw: Yaw, pitch: Schema.Int });

export type Pose = typeof Pose.Type;

/** The data `python_draws.py` exports for a family and seed; revision 0 is what Python drew. */
export const Scene = Schema.Struct({
	family: Schema.Literals(FAMILIES),
	seed: Schema.Int,
	revision: Schema.Int,
	objective: Schema.String,
	start: Pose,
	blocks: Schema.Array(Block),
});

export type Scene = typeof Scene.Type;

export class NoValidLayout extends Schema.TaggedError<NoValidLayout>()("NoValidLayout", { family: Schema.String, seed: Schema.Int }) {
	override get message(): string {
		return `no valid ${this.family} layout for seed ${this.seed} in ${MAX_DRAWS} draws`;
	}
}

/** Families with no gold: the player is scored on what it makes, not on reaching a block. */
export const isTargetless = (family: Family): boolean => family === "early_game";

type Cell = readonly [number, number];

const key = (x: number, z: number): string => `${x},${z}`;

const cellsOf = (r: Rect): Cell[] => {
	const cells: Cell[] = [];

	for (let x = r.x0; x <= r.x1; x++) for (let z = r.z0; z <= r.z1; z++) cells.push([x, z]);

	return cells;
};

const contains = (r: Rect, x: number, z: number): boolean => r.x0 <= x && x <= r.x1 && r.z0 <= z && z <= r.z1;

const distanceTo = (r: Rect, x: number, z: number): number => Math.hypot(Math.max(r.x0 - x, 0, x - (r.x1 + 1)), Math.max(r.z0 - z, 0, z - (r.z1 + 1)));

const overlaps = (a: Rect, b: Rect): boolean => a.x0 <= b.x1 && b.x0 <= a.x1 && a.z0 <= b.z1 && b.z0 <= a.z1;

const insideBox = (r: Rect, margin: number): boolean => {
	const [bx0, , bz0, bx1, , bz1] = ARENA_BOX;

	return r.x0 >= bx0 + margin && r.x1 <= bx1 - margin && r.z0 >= bz0 + margin && r.z1 <= bz1 - margin;
};

const inBox = (x: number, z: number): boolean => ARENA_BOX[0] <= x && x <= ARENA_BOX[3] && ARENA_BOX[2] <= z && z <= ARENA_BOX[5];

export const trunk = (tree: Block): Cell => [tree.rect.x0 + Math.floor(TREE_SPAN / 2), tree.rect.z0 + Math.floor(TREE_SPAN / 2)];

const cellOf = (pose: Pose): Cell => [Math.floor(pose.x), Math.floor(pose.z)];

/** The unit vector (x, z) the player looks along. */
const facing = (yaw: number): readonly [number, number] => [-Math.sin(yaw * DEG_TO_RAD), Math.cos(yaw * DEG_TO_RAD)];

export const blocksOf = (scene: Scene, kind: Kind): Block[] => scene.blocks.filter((block) => block.kind === kind);

const platformOf = (scene: Scene): Block | undefined => blocksOf(scene, "platform")[0];

/** Where the feet stand: on the floor, or on the platform. */
export const groundY = (scene: Scene): number => FLOOR_Y + 1 + (platformOf(scene)?.height ?? 0);

/** The 2x2 gold block's centre, the corner its four cells share. */
export const target = (scene: Scene): readonly [number, number] => {
	const gold = blocksOf(scene, "gold")[0];

	if (gold === undefined) throw new RangeError(`a ${scene.family} scene has no gold`);

	return [gold.rect.x1, gold.rect.z1];
};

const floorOf = (scene: Scene): string => (scene.family === "early_game" ? "grass_block" : "stone");

/** A drop more than 1.5 blocks below the ground, which only a platform's edge or its pits allow. */
export const fell = (scene: Scene, y: number): boolean => platformOf(scene) !== undefined && y < groundY(scene) - 1.5;

/** Feet back at ground level after a fall. A jump inside a pit or a step off its ledge stays below this, so neither is a new fall. */
export const backOnGround = (scene: Scene, y: number): boolean => y >= groundY(scene) - 0.5;

const pitDepth = (scene: Scene, x: number, z: number): number => Math.max(0, ...blocksOf(scene, "pit").filter((pit) => contains(pit.rect, x, z)).map((pit) => pit.height));

const neighbours = (x: number, z: number): Cell[] => [[x + 1, z], [x - 1, z], [x, z + 1], [x, z - 1]];

/** Whether a player standing in any pit cell can get back onto the platform: a step up is at most STEP_HEIGHT, a step down is free. */
const canLeavePits = (scene: Scene): boolean => {
	const platform = platformOf(scene);
	const pitCells = new Map(blocksOf(scene, "pit").flatMap((pit) => cellsOf(pit.rect)).map((cell) => [key(...cell), cell] as const));
	const out = new Set<string>();
	const isOut = ([x, z]: Cell): boolean => out.has(key(x, z)) || (platform !== undefined && contains(platform.rect, x, z) && !pitCells.has(key(x, z)));
	let grew = true;

	while (grew) {
		grew = false;

		for (const [cellKey, [x, z]] of pitCells) {
			if (out.has(cellKey)) continue;

			if (neighbours(x, z).some((next) => isOut(next) && pitDepth(scene, x, z) - pitDepth(scene, ...next) <= STEP_HEIGHT)) {
				out.add(cellKey);
				grew = true;
			}
		}
	}

	return out.size === pitCells.size;
};

/** Platform cells between the nearest pit cell and the platform's edge. */
const groundAroundPits = (scene: Scene): number => {
	const edge = platformOf(scene)?.rect;

	if (edge === undefined) return 0;
	const gaps = blocksOf(scene, "pit").flatMap((pit) => cellsOf(pit.rect)).map(([x, z]) => Math.min(x - edge.x0, edge.x1 - x, z - edge.z0, edge.z1 - z));

	return gaps.length === 0 ? 0 : Math.min(...gaps);
};

const fill = (r: Rect, y0: number, y1: number, block: string): string => `fill ${r.x0} ${y0} ${r.z0} ${r.x1} ${y1} ${r.z1} ${block}`;

/** RCON commands that build the scene in the box. The first two lay the floor and clear the air above it. */
export const commands = (scene: Scene): string[] => {
	const [bx0, by0, bz0, bx1, by1, bz1] = ARENA_BOX;
	const gy = groundY(scene);

	const trees = blocksOf(scene, "tree").flatMap((tree) => {
		const r = tree.rect;
		const [cx, cz] = trunk(tree);
		const top = gy + tree.height - 1;
		const canopy = [{ x0: r.x0 + 1, z0: r.z0, x1: r.x1 - 1, z1: r.z1 }, { x0: r.x0, z0: r.z0 + 1, x1: r.x1, z1: r.z1 - 1 }];
		const cap = [{ x0: cx - 1, z0: cz, x1: cx + 1, z1: cz }, { x0: cx, z0: cz - 1, x1: cx, z1: cz + 1 }];

		return [
			...[top - 1, top].flatMap((y) => canopy.map((c) => fill(c, y, y, LEAVES))),
			...cap.map((c) => fill(c, top + 1, top + 1, LEAVES)),
			fill({ x0: cx, z0: cz, x1: cx, z1: cz }, gy, top, "oak_log"),
		];
	});

	return [
		`fill ${bx0} ${by0} ${bz0} ${bx1} ${by0} ${bz1} ${floorOf(scene)}`,
		`fill ${bx0} ${by0 + 1} ${bz0} ${bx1} ${by1} ${bz1} air`,
		...blocksOf(scene, "platform").map((b) => fill(b.rect, FLOOR_Y + 1, FLOOR_Y + b.height, "stone")),
		...blocksOf(scene, "pit").map((b) => fill(b.rect, gy - b.height, gy - 1, "air")),
		...blocksOf(scene, "outcrop").map((b) => fill(b.rect, gy, gy + b.height - 1, "stone")),
		...trees,
		...blocksOf(scene, "gold").map((b) => fill(b.rect, gy, gy, "gold_block")),
	];
};

/** Python's `json.dumps([commands, asdict(start), objective])`: the pose's x and z are floats, the rest whole. */
const digestText = (scene: Scene): string => {
	const { x, y, z, yaw, pitch } = scene.start;
	const pose = `{"x": ${pythonFloat(x)}, "y": ${y}, "z": ${pythonFloat(z)}, "yaw": ${yaw}, "pitch": ${pitch}}`;

	return `[[${commands(scene).map((command) => JSON.stringify(command)).join(", ")}], ${pose}, ${JSON.stringify(scene.objective)}]`;
};

/** Names the exact blocks, pose and objective, so a changed generator cannot pass for the old layout. */
export const digest = (scene: Scene): string => new Bun.CryptoHasher("sha256").update(digestText(scene)).digest("hex").slice(0, 12);

/** The scene on the block grid: which cells are hazards and which are solid. */
export interface Grid {
	readonly hazard: ReadonlySet<string>;
	readonly blocked: ReadonlySet<string>;
}

export const gridOf = (scene: Scene): Grid => {
	const platform = platformOf(scene);
	const hazard = new Set<string>();

	if (platform !== undefined) {
		const [bx0, , bz0, bx1, , bz1] = ARENA_BOX;

		for (let x = bx0; x <= bx1; x++) for (let z = bz0; z <= bz1; z++) if (!contains(platform.rect, x, z)) hazard.add(key(x, z));

		for (const [x, z] of blocksOf(scene, "pit").flatMap((pit) => cellsOf(pit.rect))) hazard.add(key(x, z));
	}

	const solid = [...blocksOf(scene, "gold"), ...blocksOf(scene, "outcrop")].flatMap((block) => cellsOf(block.rect));
	const blocked = new Set([...solid, ...blocksOf(scene, "tree").map(trunk)].map(([x, z]) => key(x, z)));

	return { hazard, blocked };
};

const distanceToHazard = (grid: Grid, x: number, z: number, within = 8.0): number => {
	const reach = Math.ceil(within);
	let nearest = Infinity;

	for (let cx = Math.floor(x) - reach; cx <= Math.floor(x) + reach; cx++) {
		for (let cz = Math.floor(z) - reach; cz <= Math.floor(z) + reach; cz++) {
			if (grid.hazard.has(key(cx, cz))) nearest = Math.min(nearest, distanceTo({ x0: cx, z0: cz, x1: cx, z1: cz }, x, z));
		}
	}

	return nearest;
};

/** Steps of the shortest route over the block grid from the start to a cell where `goal` holds, never entering a blocked cell or one of `avoid`. */
const stepsTo = (scene: Scene, grid: Grid, goal: (x: number, z: number) => boolean, avoid: ReadonlySet<string> = new Set()): number | undefined => {
	const start = cellOf(scene.start);
	const seen = new Map([[key(...start), 0]]);
	const queue: Cell[] = [start];

	for (let at = 0; at < queue.length; at++) {
		const [x, z] = queue[at] ?? start;
		const steps = seen.get(key(x, z)) ?? 0;

		if (goal(x, z)) return steps;

		for (const [nx, nz] of neighbours(x, z)) {
			const next = key(nx, nz);

			if (!seen.has(next) && !grid.blocked.has(next) && !avoid.has(next) && inBox(nx, nz)) {
				seen.set(next, steps + 1);
				queue.push([nx, nz]);
			}
		}
	}

	return undefined;
};

/** Steps from the start to within GOAL_RADIUS of the gold, never touching a hazard cell or a cell next to one. */
export const pathLength = (scene: Scene, grid: Grid = gridOf(scene)): number | undefined => {
	const [tx, tz] = target(scene);
	const [bx0, , bz0, bx1, , bz1] = ARENA_BOX;
	const unsafe = new Set<string>();

	for (let x = bx0 - 1; x <= bx1 + 1; x++) {
		for (let z = bz0 - 1; z <= bz1 + 1; z++) {
			if ([-1, 0, 1].some((dx) => [-1, 0, 1].some((dz) => grid.hazard.has(key(x + dx, z + dz))))) unsafe.add(key(x, z));
		}
	}

	return stepsTo(scene, grid, (x, z) => Math.hypot(x + 0.5 - tx, z + 0.5 - tz) <= GOAL_RADIUS, unsafe);
};

const linePoints = (scene: Scene, spacing = 0.25): Array<readonly [number, number]> => {
	const [tx, tz] = target(scene);
	const { x: sx, z: sz } = scene.start;
	const steps = Math.max(1, Math.trunc(Math.hypot(tx - sx, tz - sz) / spacing));

	return Array.from({ length: steps + 1 }, (_, i) => [sx + ((tx - sx) * i) / steps, sz + ((tz - sz) * i) / steps] as const);
};

/** Closest the straight line from the start to the gold comes to a hazard, in blocks. 0 means it crosses one. */
const lineClearance = (scene: Scene, grid: Grid): number => Math.min(...linePoints(scene).map(([x, z]) => distanceToHazard(grid, x, z)));

/** Degrees between the start's view axis and the direction to the point. */
const angleTo = (scene: Scene, x: number, z: number): number => {
	const [dx, dz] = [x - scene.start.x, z - scene.start.z];
	const [fx, fz] = facing(scene.start.yaw);

	return Math.acos(Math.max(-1.0, Math.min(1.0, (fx * dx + fz * dz) / Math.hypot(dx, dz)))) * RAD_TO_DEG;
};

const cliffLedgeRule = (scene: Scene, grid: Grid): string | undefined => {
	const ok =
		blocksOf(scene, "pit").length > 0 &&
		lineClearance(scene, grid) === 0 &&
		canLeavePits(scene) &&
		groundAroundPits(scene) >= GROUND_AROUND_PIT &&
		angleTo(scene, ...target(scene)) <= VIEW_HALF_ANGLE;

	return ok ? undefined : "needs a pit on the straight line that can be climbed out of, ground all round it and a visible gold";
};

const nextTo = (cells: ReadonlySet<string>) => (x: number, z: number): boolean => neighbours(x, z).some(([nx, nz]) => cells.has(key(nx, nz)));

const within = (value: number, [lo, hi]: readonly [number, number]): boolean => lo <= value && value <= hi;

const EARLY_GAME_RULE = "needs 2 or 3 separate trees a few blocks away, one of them in view, one stone outcrop, and all of them reachable on foot";

const earlyGameRule = (scene: Scene, grid: Grid): string | undefined => {
	const trees = blocksOf(scene, "tree");
	const outcrops = blocksOf(scene, "outcrop");
	const { x: sx, z: sz } = scene.start;
	const placed = [...trees, ...outcrops].map((block) => block.rect);
	const centre = (tree: Block): readonly [number, number] => [trunk(tree)[0] + 0.5, trunk(tree)[1] + 0.5];
	const near = trees.every((tree) => within(Math.hypot(centre(tree)[0] - sx, centre(tree)[1] - sz), TREE_NEAR));
	const inView = trees.some((tree) => angleTo(scene, ...centre(tree)) <= VIEW_HALF_ANGLE);
	const [outcrop] = outcrops;

	if (outcrop === undefined) return EARLY_GAME_RULE;

	const built =
		TREE_COUNTS.some((count) => count === trees.length) &&
		outcrops.length === 1 &&
		trees.every((tree) => within(tree.height, TREE_LOGS) && tree.rect.x1 - tree.rect.x0 + 1 === TREE_SPAN && tree.rect.z1 - tree.rect.z0 + 1 === TREE_SPAN) &&
		within(outcrop.height, OUTCROP_HEIGHTS) &&
		within(distanceTo(outcrop.rect, sx, sz), OUTCROP_NEAR) &&
		!placed.some((a, i) => placed.slice(i + 1).some((b) => overlaps(a, b)));

	const reachable = (): boolean =>
		[...trees.map((tree) => new Set([key(...trunk(tree))])), new Set(cellsOf(outcrop.rect).map(([x, z]) => key(x, z)))].every((cells) => stepsTo(scene, grid, nextTo(cells)) !== undefined);

	return built && near && inView && reachable() ? undefined : EARLY_GAME_RULE;
};

const pythonList = (items: ReadonlyArray<string>): string => `[${items.map((item) => `'${item}'`).join(", ")}]`;

/** Everything wrong with a scene. Empty means it is fit to run. */
export const problems = (scene: Scene): string[] => {
	const golds = blocksOf(scene, "gold");
	const [gold] = golds;

	if (isTargetless(scene.family)) {
		if (golds.length > 0) return ["this family has no gold"];
	} else if (gold === undefined || golds.length !== 1 || gold.rect.x1 - gold.rect.x0 !== 1 || gold.rect.z1 - gold.rect.z0 !== 1) {
		return ["needs exactly one 2x2 gold block"];
	}

	const out = scene.blocks.filter((block) => !insideBox(block.rect, block.kind === "platform" ? PLATFORM_MARGIN : BOX_MARGIN)).map((block) => block.kind);

	if (out.length > 0) return [`outside the arena box: ${pythonList([...new Set(out)].toSorted())}`];
	const platform = platformOf(scene);
	const found: string[] = [];

	if (platform !== undefined) {
		const p = platform.rect;
		const leaves = (r: Rect): boolean => !overlaps(p, r) || r.x0 < p.x0 || r.x1 > p.x1 || r.z0 < p.z0 || r.z1 > p.z1;

		if (blocksOf(scene, "pit").some((pit) => leaves(pit.rect))) found.push("pit leaves the platform");

		if (golds.some((g) => cellsOf(g.rect).some(([x, z]) => !contains(p, x, z)))) found.push("gold off the platform");
	}

	if (found.length > 0) return found;
	const grid = gridOf(scene);
	const start = key(...cellOf(scene.start));

	if (grid.hazard.has(start) || grid.blocked.has(start)) return ["the start is on a hazard or a block"];

	if (scene.start.y !== groundY(scene)) found.push("the start is not at ground level");

	if (distanceToHazard(grid, scene.start.x, scene.start.z) < START_HAZARD_CLEARANCE) found.push(`the start is closer than ${START_HAZARD_CLEARANCE} blocks to a hazard`);

	if (!isTargetless(scene.family) && pathLength(scene, grid) === undefined) found.push("the gold cannot be reached without touching a hazard");
	const rule = scene.family === "cliff_ledge" ? cliffLedgeRule(scene, grid) : earlyGameRule(scene, grid);

	return rule === undefined ? found : [...found, rule];
};

/** A block in the start's frame: cell offsets ahead (a) and to the left (l) of the start cell, both ends included. */
interface LocalBlock {
	readonly kind: Kind;
	readonly a0: number;
	readonly a1: number;
	readonly l0: number;
	readonly l1: number;
	readonly height: number;
}

interface Layout {
	readonly yaw: Yaw;
	readonly blocks: ReadonlyArray<LocalBlock>;
}

const YAWS = [0, 90, 180, 270] as const;

/** For each yaw, one step ahead and one step to the left as world steps (x, z). */
const AXES: Record<Yaw, readonly [Cell, Cell]> = { 0: [[0, 1], [1, 0]], 90: [[-1, 0], [0, 1]], 180: [[0, -1], [-1, 0]], 270: [[1, 0], [0, -1]] };

const worldRect = (block: LocalBlock, yaw: Yaw, [sx, sz]: Cell): Rect => {
	const [[afx, afz], [lfx, lfz]] = AXES[yaw];
	const corners = [block.a0, block.a1].flatMap((a) => [block.l0, block.l1].map((l) => [sx + a * afx + l * lfx, sz + a * afz + l * lfz] as const));
	const xs = corners.map(([x]) => x);
	const zs = corners.map(([, z]) => z);

	return { x0: Math.min(...xs), z0: Math.min(...zs), x1: Math.max(...xs), z1: Math.max(...zs) };
};

/** `random.int`, or undefined for an empty range, which Python's `randint` refuses before it draws. */
const intIn = (random: DrawRandom, lo: number, hi: number): number | undefined => (hi < lo ? undefined : random.int(lo, hi));

/** Puts a layout somewhere in the box: any start cell that keeps every block inside it works, and the draw picks one. */
const place = (family: Family, seed: number, revision: number, layout: Layout, random: DrawRandom): Scene | undefined => {
	const [bx0, , bz0, bx1, , bz1] = ARENA_BOX;
	const spans = [...layout.blocks.map((block) => worldRect(block, layout.yaw, [0, 0])), { x0: 0, z0: 0, x1: 0, z1: 0 }];
	const [loX, hiX] = [bx0 + BOX_MARGIN - Math.min(...spans.map((r) => r.x0)), bx1 - BOX_MARGIN - Math.max(...spans.map((r) => r.x1))];
	const [loZ, hiZ] = [bz0 + BOX_MARGIN - Math.min(...spans.map((r) => r.z0)), bz1 - BOX_MARGIN - Math.max(...spans.map((r) => r.z1))];

	if (loX > hiX || loZ > hiZ) return undefined;
	const start: Cell = [random.int(loX, hiX), random.int(loZ, hiZ)];
	const blocks = layout.blocks.map((block) => ({ kind: block.kind, rect: worldRect(block, layout.yaw, start), height: block.height }));
	const platform = blocks.find((block) => block.kind === "platform");
	const y = FLOOR_Y + 1 + (platform?.height ?? 0);
	const objective = isTargetless(family) ? "" : "walk to the gold block";

	return { family, seed, revision, objective, start: { x: start[0] + 0.5, y, z: start[1] + 0.5, yaw: layout.yaw, pitch: START_PITCH }, blocks };
};

/** A gold block drawn by distance and bearing (degrees, positive to the left): its centre ahead and left, and the block. */
const drawTarget = (random: DrawRandom, distance: readonly [number, number], bearing: readonly [number, number]) => {
	const d = random.int(...distance);
	const theta = random.int(...bearing) * DEG_TO_RAD;
	const [ahead, left] = [d * Math.cos(theta), d * Math.sin(theta)];
	const [a0, l0] = [round(ahead - 0.5, 0), round(left - 0.5, 0)];

	return { ahead: a0 + 0.5, left: l0 + 0.5, gold: { kind: "gold", a0, a1: a0 + 1, l0, l1: l0 + 1, height: 1 } satisfies LocalBlock };
};

/**
 * A pit across the line, LEDGE_PIT_DEPTH deep, its far row one block shallower so a player who falls in walks forward and jumps out. The
 * platform keeps GROUND_AROUND_PIT or more cells of ground on every side, so the way round is wide and the edge is far.
 */
const drawCliffLedge = (random: DrawRandom): Layout | undefined => {
	const { ahead: ca, left: cl, gold } = drawTarget(random, [12, 16], [-12, 12]);
	const [length, width] = [random.int(3, 4), random.int(5, 8)];
	const front = intIn(random, 4, Math.trunc(ca) - 4 - length);

	if (front === undefined) return undefined;
	const lateral = (cl * (front + (length - 1) / 2)) / ca;
	const l0 = round(lateral + random.uniform(-2, 2) - (width - 1) / 2, 0);
	const l1 = l0 + width - 1;
	const pit: LocalBlock = { kind: "pit", a0: front, a1: front + length - 2, l0, l1, height: LEDGE_PIT_DEPTH };
	const ledge: LocalBlock = { kind: "pit", a0: front + length - 1, a1: front + length - 1, l0, l1, height: LEDGE_PIT_DEPTH - STEP_HEIGHT };
	const [back, aheadMargin] = [random.int(3, 5), random.int(3, 5)];
	const left = Math.min(l0, gold.l0, 0) - GROUND_AROUND_PIT - random.int(0, 2);
	const right = Math.max(l1, gold.l1, 0) + GROUND_AROUND_PIT + random.int(0, 2);
	const platform: LocalBlock = { kind: "platform", a0: -back, a1: Math.trunc(ca) + aheadMargin, l0: left, l1: right, height: PLATFORM_HEIGHT };

	return { yaw: random.pick(YAWS), blocks: [platform, pit, ledge, gold] };
};

/**
 * 2 or 3 trees of 4 to 6 logs, 4 to 9 blocks from the start (the first within 35 degrees of the view axis, the others up to 100 degrees to
 * a side), and one outcrop of stone 2 or 3 high, 8 to 14 blocks away at up to 100 degrees to a side. The family rule rejects overlaps.
 */
const drawEarlyGame = (random: DrawRandom): Layout => {
	const around = (distance: readonly [number, number], bearing: number): readonly [number, number] => {
		const d = random.int(...distance);
		const theta = random.int(-bearing, bearing) * DEG_TO_RAD;

		return [d * Math.cos(theta), d * Math.sin(theta)];
	};

	const radius = Math.floor(TREE_SPAN / 2);

	const trees = Array.from({ length: random.pick(TREE_COUNTS) }, (_, n): LocalBlock => {
		const [ahead, left] = around([4, 9], n === 0 ? 35 : 100);
		const [a, l] = [round(ahead, 0), round(left, 0)];

		return { kind: "tree", a0: a - radius, a1: a + radius, l0: l - radius, l1: l + radius, height: random.int(...TREE_LOGS) };
	});

	const [ahead, left] = around([8, 14], 100);
	const [depth, width] = [random.int(2, 3), random.int(3, 4)];
	const [a0, l0] = [round(ahead - depth / 2, 0), round(left - width / 2, 0)];
	const outcrop: LocalBlock = { kind: "outcrop", a0, a1: a0 + depth - 1, l0, l1: l0 + width - 1, height: random.int(...OUTCROP_HEIGHTS) };

	return { yaw: random.pick(YAWS), blocks: [...trees, outcrop] };
};

const DRAWS: Record<Family, (random: DrawRandom) => Layout | undefined> = { cliff_ledge: drawCliffLedge, early_game: drawEarlyGame };

/** The scene a family's seed plays at `revision`. A layout that fails validation is redrawn from the same stream. */
export const drawScene = (family: Family, seed: number, revision: number = FAMILY_REVISION[family]): Effect.Effect<Scene, RevisionDrawnByPython | NoValidLayout> =>
	drawRandomForRevision(family, seed, revision).pipe(
		Effect.flatMap((random) => {
			for (let draw = 0; draw < MAX_DRAWS; draw++) {
				const layout = DRAWS[family](random);
				const scene = layout && place(family, seed, revision, layout, random);

				if (scene !== undefined && problems(scene).length === 0) return Effect.succeed(scene);
			}

			return Effect.fail(new NoValidLayout({ family, seed }));
		}),
	);
