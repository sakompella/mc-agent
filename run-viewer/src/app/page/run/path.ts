import { Option } from "effect";
import { Canvas } from "foldkit";
import { createLazy, type Html, type HtmlBuilder } from "foldkit/html";
import { bounds, grid, type Placement, place, stillAt } from "../../../view/arena-map.ts";
import { memo } from "../../../view/memo.ts";
import type { Evaluator, Track } from "../../../wire.ts";
import { Message } from "./main.ts";

type H = HtmlBuilder<Message>;

type Sample = Track["samples"][number];

/** The path's size on the page, in CSS pixels; the canvas has `DENSITY` units for each. */
const WIDTH = 200;

const HEIGHT = 84;

const DENSITY = 2;

/** A longer step between samples is a teleport (a respawn), not walking, so the line breaks there. */
const JUMP_BLOCKS = 4;

/** A sample the drawing keeps; `jumped` when the player teleported to it from the sample before. */
interface Kept {
	readonly at: number;
	readonly x: number;
	readonly z: number;
	readonly jumped: boolean;
}

/** Samples nearer than this to the last one kept, in canvas units, are left out of the drawing: an eight-hour run has more samples than the path has pixels. */
const KEEP_UNITS = 0.5;

/** The samples the drawing keeps: the first, each one that moved `KEEP_UNITS` from the last kept or after a teleport, and the last. */
const thinned = (map: Placement, samples: ReadonlyArray<Sample>): ReadonlyArray<Kept> => {
	const kept: Array<Kept> = [];
	const near = KEEP_UNITS / map.cell;

	samples.forEach((sample, index) => {
		const previous = samples[index - 1];
		const jumped = previous === undefined || Math.hypot(sample.x - previous.x, sample.z - previous.z) > JUMP_BLOCKS;
		const last = kept.at(-1);

		if (last === undefined || jumped || index === samples.length - 1 || Math.hypot(sample.x - last.x, sample.z - last.z) >= near) kept.push({ at: sample.at, x: sample.x, z: sample.z, jumped });
	});

	return kept;
};

interface Drawn {
	readonly map: Placement;
	readonly kept: ReadonlyArray<Kept>;
}

const drawn = new WeakMap<Track, Drawn>();

/** The track's placement on the path box and its thinned samples, worked out once a track. */
const drawnOf = (track: Track): Drawn =>
	memo(drawn, track, ({ samples }) => {
		const map = place(bounds([], samples), WIDTH, HEIGHT);

		return { map, kept: thinned(map, samples) };
	});

/** The index of the newest kept sample at or before `at`, or -1 before the first. */
const sampleAt = (kept: ReadonlyArray<Kept>, at: number): number => {
	let low = 0;
	let high = kept.length;

	while (low < high) {
		const middle = (low + high) >> 1;

		if ((kept[middle]?.at ?? Infinity) <= at) low = middle + 1;
		else high = middle;
	}

	return low - 1;
};

const line = (map: Placement, kept: ReadonlyArray<Kept>, from: number, to: number, stroke: string, lineWidth: number) =>
	Canvas.Path({
		instructions: kept.slice(from, to + 1).map((sample, offset) => {
			const point = { x: map.x(sample.x), y: map.z(sample.z) };

			return offset === 0 || sample.jumped ? Canvas.MoveTo(point) : Canvas.LineTo(point);
		}),
		stroke,
		lineWidth,
		lineJoin: "Round",
	});

const diamond = (x: number, z: number, fill: string) =>
	Canvas.Path({ instructions: [Canvas.MoveTo({ x, y: z - 5 }), Canvas.LineTo({ x: x + 4, y: z }), Canvas.LineTo({ x, y: z + 5 }), Canvas.LineTo({ x: x - 4, y: z }), Canvas.Close()], fill });

const cross = (x: number, z: number) =>
	Canvas.Path({
		instructions: [Canvas.MoveTo({ x: x - 4, y: z - 4 }), Canvas.LineTo({ x: x + 4, y: z + 4 }), Canvas.MoveTo({ x: x + 4, y: z - 4 }), Canvas.LineTo({ x: x - 4, y: z + 4 })],
		stroke: "#e0564f",
		lineWidth: 2.5,
	});

/** The player's path from above up to the playhead: bright before it, faint after, with the start, the end, milestones, deaths and the player now. */
const pathDrawing = (map: Placement, evaluator: Evaluator, track: Track, samples: ReadonlyArray<Kept>, now: number, reached: number) => {
	const point = (index: number): Option.Option<{ readonly x: number; readonly z: number }> =>
		Option.map(Option.fromUndefinedOr(samples[index]), (sample) => ({ x: map.x(sample.x), z: map.z(sample.z) }));

	const region = Option.fromNullOr(evaluator.region);

	return [
		...grid(map),
		...Option.toArray(
			Option.map(region, ([x0 = 0, , z0 = 0, x1 = 0, , z1 = 0]) =>
				Canvas.Rect({ x: map.x(x0), y: map.z(z0), width: (x1 + 1 - x0) * map.cell, height: (z1 + 1 - z0) * map.cell, stroke: "#4a3560", lineWidth: 1.5 }),
			),
		),
		line(map, samples, Math.max(0, now), samples.length - 1, "#3a3a46", 1),
		...(now >= 0 ? [line(map, samples, 0, now, "#c792ea", 2)] : []),
		...Option.toArray(Option.map(point(0), ({ x, z }) => Canvas.Circle({ x, y: z, radius: 4, fill: "#8fcf8a" }))),
		...Option.toArray(Option.map(point(samples.length - 1), ({ x, z }) => Canvas.Rect({ x: x - 4, y: z - 4, width: 8, height: 8, stroke: "#f0f0f2", lineWidth: 2 }))),
		...evaluator.milestones.flatMap((milestone) => Option.toArray(Option.map(point(sampleAt(samples, milestone.at)), ({ x, z }) => diamond(x, z, milestone.at <= reached ? "#c792ea" : "#5b4a6e")))),
		...track.deaths.flatMap((death) => Option.toArray(Option.map(point(sampleAt(samples, death)), ({ x, z }) => cross(x, z)))),
		...Option.toArray(Option.map(point(now), ({ x, z }) => Canvas.Circle({ x, y: z, radius: 5, fill: "#f0f0f2", stroke: "#0b0b0d", lineWidth: 2 }))),
	];
};

/** Where the player stood all run when it never moved a block, else none. */
export const stayedAt = (track: Track): Option.Option<{ readonly x: number; readonly z: number }> => Option.fromNullOr(stillAt(track.samples));

const canvas = createLazy();

const canvasOf = (h: H, evaluator: Evaluator, track: Track, now: number, reached: number): Html => {
	const { map, kept } = drawnOf(track);

	return Canvas.view(
		{
			width: WIDTH * DENSITY,
			height: HEIGHT * DENSITY,
			className: "path",
			"shapes": [Canvas.Group({ scale: { x: DENSITY, y: DENSITY }, "shapes": pathDrawing(map, evaluator, track, kept, now, reached) })],
			onPointerDown: ({ x, y }) => {
				const block = map.toBlock(x / DENSITY, y / DENSITY);

				return Message.ClickedPath({ x: block.x, z: block.z });
			},
		},
		h,
	);
};

/** The path box: the map, which jumps to the moment the player stood nearest a click, and its key. The map is drawn again only when the playhead reaches another kept sample or milestone. */
export const pathView = (h: H, evaluator: Evaluator, track: Track, at: number): Html =>
	h.div(
		[h.Class("pathbox")],
		[
			h.div(
				[h.Class("pathkey")],
				[
					`path · ${track.samples.length} samples · `,
					h.span([h.Class("start")], ["● start"]),
					" ■ end ",
					h.span([h.Class("death")], ["✕ death"]),
					" ",
					h.span([h.Class("ms")], ["◆ milestone"]),
					" ○ now",
				],
			),
			canvas(canvasOf, [h, evaluator, track, sampleAt(drawnOf(track).kept, at), Math.max(-Infinity, ...evaluator.milestones.map((milestone) => milestone.at).filter((when) => when <= at))]),
		],
	);
