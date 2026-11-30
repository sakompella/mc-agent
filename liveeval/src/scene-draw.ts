import { Effect, Schema } from "effect";
import { round } from "@lamo/core/python-numbers";
import type { DrawRandom } from "./draw-random.ts";
import { drawRandomForRevision, type RevisionDrawnByPython } from "./draw-revision.ts";
import {
	ARENA_BOX,
	BOX_MARGIN,
	type Cell,
	DEG_TO_RAD,
	FAMILY_REVISION,
	type Family,
	FLOOR_Y,
	GROUND_AROUND_PIT,
	isTargetless,
	type Kind,
	OUTCROP_HEIGHTS,
	problems,
	type Rect,
	type Scene,
	STEP_HEIGHT,
	TREE_COUNTS,
	TREE_LOGS,
	TREE_SPAN,
	type Yaw,
} from "./scene.ts";

/** How a scene is drawn: a family's layout in the start's frame, drawn from the seed's stream, put somewhere in the box, and redrawn until it has no problems. */

/** A drop of 4 cannot be climbed back (a jump clears 1.25) and costs half a heart. */
const PLATFORM_HEIGHT = 4;

const START_PITCH = 5;

const LEDGE_PIT_DEPTH = 2;

const MAX_DRAWS = 200;

export class NoValidLayout extends Schema.TaggedError<NoValidLayout>()("NoValidLayout", { family: Schema.String, seed: Schema.Int }) {
	override get message(): string {
		return `no valid ${this.family} layout for seed ${this.seed} in ${MAX_DRAWS} draws`;
	}
}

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
const AXES: Record<Yaw, readonly [Cell, Cell]> = {
	0: [
		[0, 1],
		[1, 0],
	],
	90: [
		[-1, 0],
		[0, 1],
	],
	180: [
		[0, -1],
		[-1, 0],
	],
	270: [
		[1, 0],
		[0, -1],
	],
};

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
