import { Option } from "effect";
import { Canvas } from "foldkit";
import type { Placement } from "../../../view/arena-map.ts";
import type { Tally } from "../../../view/heat.ts";
import type { HeatRun, Region } from "../../../wire.ts";
import type { Metric } from "./query.ts";

type Drawn = Parameters<typeof Canvas.Group>[0]["shapes"][number];

/** Magma's stops. A log scale, so the few columns where runs start or wait do not wash out the rest; any time at all is visibly above nothing. */
const RAMP: ReadonlyArray<readonly [number, number, number]> = [
	[59, 15, 112],
	[140, 41, 129],
	[222, 73, 104],
	[254, 159, 109],
	[252, 253, 191],
];

const stop = (index: number): readonly [number, number, number] => RAMP[Math.min(Math.max(index, 0), RAMP.length - 1)] ?? [0, 0, 0];

const LOWEST = 0.12;

/** The colour at `f`, 0 to 1 along the ramp. */
export const color = (f: number, alpha = 1): string => {
	const at = Math.min(Math.max(f, 0), 1) * (RAMP.length - 1);
	const index = Math.min(RAMP.length - 2, Math.floor(at));
	const [low, high] = [stop(index), stop(index + 1)];
	const mixed = low.map((channel, k) => Math.round(channel + ((high[k] ?? channel) - channel) * (at - index)));

	return `rgba(${mixed.join(", ")}, ${alpha})`;
};

/** Where a value falls on the ramp when the most any column holds is `max`. */
export const level = (value: number, max: number): number => LOWEST + ((1 - LOWEST) * Math.log1p(value)) / Math.log1p(max);

/** The scale bar's gradient, from the least heat to the most. */
export const ramp = (): string => `linear-gradient(to right, ${Array.from({ length: 9 }, (_, step) => color(LOWEST + ((1 - LOWEST) * step) / 8)).join(", ")})`;

const regionOutline = (map: Placement, [x0, , z0, x1, , z1]: Region) => Canvas.Rect({ x: map.x(x0), y: map.z(z0), width: (x1 + 1 - x0) * map.cell, height: (z1 + 1 - z0) * map.cell, stroke: "#4a3560", lineWidth: 1.5 });

/** A run's path in its colour, outlined so it reads over the heat, from a dot at the start to a square at the end; a marked one is drawn bolder. */
const pathDrawing = (map: Placement, run: HeatRun, stroke: string, strong: boolean): ReadonlyArray<Drawn> => {
	const points = run.path.map(([x, z]) => ({ x: map.x(x), y: map.z(z) }));
	const instructions = points.map((point, index) => (index === 0 ? Canvas.MoveTo(point) : Canvas.LineTo(point)));
	const end = strong ? 9 : 6;

	return Option.match(Option.all({ first: Option.fromUndefinedOr(points[0]), last: Option.fromUndefinedOr(points.at(-1)) }), {
		onNone: () => [],
		onSome: ({ first, last }) => [
			Canvas.Path({ instructions, stroke: "rgba(0, 0, 0, 0.7)", lineWidth: strong ? 5 : 3, lineJoin: "Round", lineCap: "Round" }),
			Canvas.Path({ instructions, stroke, lineWidth: strong ? 2.5 : 1.2, lineJoin: "Round", lineCap: "Round" }),
			Canvas.Circle({ x: first.x, y: first.y, radius: strong ? 5 : 3.5, fill: stroke, stroke: "#000", lineWidth: 1.5 }),
			Canvas.Rect({ x: last.x - end / 2, y: last.y - end / 2, width: end, height: end, fill: stroke, stroke: "#000", lineWidth: 1.5 }),
		],
	});
};

export interface Drawing {
	readonly counted: Tally<HeatRun>;
	readonly metric: Metric;
	/** How opaque the heat is: less over a map, so the ground shows through. */
	readonly alpha: number;
	readonly paths: boolean;
	readonly marked: ReadonlySet<string>;
}

/** The heat, the arena regions and the paths: every shown run's when `paths` is on, and a marked run's (pinned or hovered) always, on top. */
export const heatDrawing = (map: Placement, { counted, metric, alpha, paths, marked }: Drawing): ReadonlyArray<Drawn> => {
	const max = counted.max[metric];
	const colourOf = (run: HeatRun): string => counted.colours.get(run.id) ?? "#fff";
	const size = Math.max(1, map.cell);

	return [
		...[...counted.cells.values()].map((cell) => Canvas.Rect({ x: map.x(cell.x), y: map.z(cell.z), width: size, height: size, fill: color(level(cell[metric], max), alpha) })),
		...counted.regions.map((region) => regionOutline(map, region)),
		...(paths ? counted.shown.filter((run) => !marked.has(run.id)).flatMap((run) => pathDrawing(map, run, colourOf(run), false)) : []),
		...counted.runs.filter((run) => marked.has(run.id)).flatMap((run) => pathDrawing(map, run, colourOf(run), true)),
	];
};
