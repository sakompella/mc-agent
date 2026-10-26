import { Option } from "effect";
import { Canvas } from "foldkit";
import type { Html, HtmlBuilder } from "foldkit/html";
import { bounds, gridLines, type Placement, place, stillAt } from "../../../view/arena-map.ts";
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

const FONT = "10px ui-monospace, Menlo, monospace";

const sampleAt = (samples: ReadonlyArray<Sample>, at: number): number => samples.findLastIndex((sample) => sample.at <= at);

const line = (map: Placement, samples: ReadonlyArray<Sample>, from: number, to: number, stroke: string, lineWidth: number) =>
	Canvas.Path({
		instructions: samples.slice(from, to + 1).map((sample, offset) => {
			const previous = samples[from + offset - 1];
			const point = { x: map.x(sample.x), y: map.z(sample.z) };

			return offset === 0 || previous === undefined || Math.hypot(sample.x - previous.x, sample.z - previous.z) > JUMP_BLOCKS ? Canvas.MoveTo(point) : Canvas.LineTo(point);
		}),
		stroke,
		lineWidth,
		lineJoin: "Round",
	});

const grid = (map: Placement) => {
	const { box } = map;

	return [
		Canvas.Rect({ x: map.x(box.x0), y: map.z(box.z0), width: map.cell * (box.x1 - box.x0), height: map.cell * (box.z1 - box.z0), fill: "#0e0e12" }),
		...gridLines(map, box.x0, box.x1).flatMap(({ at, major, labelled }) => [
			Canvas.Path({ instructions: [Canvas.MoveTo({ x: map.x(at), y: map.z(box.z0) }), Canvas.LineTo({ x: map.x(at), y: map.z(box.z1) })], stroke: major ? "#2a2a33" : "#17171d", lineWidth: 1 }),
			...(labelled ? [Canvas.Text({ x: map.x(at), y: map.z(box.z0) - 6, content: String(at), font: FONT, fill: "#85858e", align: "Center" })] : []),
		]),
		...gridLines(map, box.z0, box.z1).flatMap(({ at, major, labelled }) => [
			Canvas.Path({ instructions: [Canvas.MoveTo({ x: map.x(box.x0), y: map.z(at) }), Canvas.LineTo({ x: map.x(box.x1), y: map.z(at) })], stroke: major ? "#2a2a33" : "#17171d", lineWidth: 1 }),
			...(labelled ? [Canvas.Text({ x: map.x(box.x0) - 4, y: map.z(at) + 3, content: String(at), font: FONT, fill: "#85858e", align: "Right" })] : []),
		]),
		Canvas.Text({ x: map.x(box.x0) - 4, y: map.z(box.z0) - 6, content: "z╲x", font: FONT, fill: "#c792ea", align: "Right" }),
	];
};

const diamond = (x: number, z: number, fill: string) =>
	Canvas.Path({ instructions: [Canvas.MoveTo({ x, y: z - 5 }), Canvas.LineTo({ x: x + 4, y: z }), Canvas.LineTo({ x, y: z + 5 }), Canvas.LineTo({ x: x - 4, y: z }), Canvas.Close()], fill });

const cross = (x: number, z: number) =>
	Canvas.Path({ instructions: [Canvas.MoveTo({ x: x - 4, y: z - 4 }), Canvas.LineTo({ x: x + 4, y: z + 4 }), Canvas.MoveTo({ x: x + 4, y: z - 4 }), Canvas.LineTo({ x: x - 4, y: z + 4 })], stroke: "#e0564f", lineWidth: 2.5 });

/** The player's path from above up to the playhead: bright before it, faint after, with the start, the end, milestones, deaths and the player now. */
const pathDrawing = (map: Placement, evaluator: Evaluator, track: Track, at: number) => {
	const { samples } = track;
	const now = sampleAt(samples, at);
	const point = (index: number): Option.Option<{ readonly x: number; readonly z: number }> => Option.map(Option.fromUndefinedOr(samples[index]), (sample) => ({ x: map.x(sample.x), z: map.z(sample.z) }));
	const region = Option.fromNullOr(evaluator.region);

	return [
		...grid(map),
		...Option.toArray(
			Option.map(region, ([x0 = 0, , z0 = 0, x1 = 0, , z1 = 0]) => Canvas.Rect({ x: map.x(x0), y: map.z(z0), width: (x1 + 1 - x0) * map.cell, height: (z1 + 1 - z0) * map.cell, stroke: "#4a3560", lineWidth: 1.5 })),
		),
		line(map, samples, Math.max(0, now), samples.length - 1, "#3a3a46", 1),
		...(now >= 0 ? [line(map, samples, 0, now, "#c792ea", 2)] : []),
		...Option.toArray(Option.map(point(0), ({ x, z }) => Canvas.Circle({ x, y: z, radius: 4, fill: "#8fcf8a" }))),
		...Option.toArray(Option.map(point(samples.length - 1), ({ x, z }) => Canvas.Rect({ x: x - 4, y: z - 4, width: 8, height: 8, stroke: "#f0f0f2", lineWidth: 2 }))),
		...evaluator.milestones.flatMap((milestone) => Option.toArray(Option.map(point(sampleAt(samples, milestone.at)), ({ x, z }) => diamond(x, z, milestone.at <= at ? "#c792ea" : "#5b4a6e")))),
		...track.deaths.flatMap((death) => Option.toArray(Option.map(point(sampleAt(samples, death)), ({ x, z }) => cross(x, z)))),
		...Option.toArray(Option.map(point(now), ({ x, z }) => Canvas.Circle({ x, y: z, radius: 5, fill: "#f0f0f2", stroke: "#0b0b0d", lineWidth: 2 }))),
	];
};

/** Where the player stood all run when it never moved a block, else none. */
export const stayedAt = (track: Track): Option.Option<{ readonly x: number; readonly z: number }> => Option.fromNullOr(stillAt(track.samples));

/** The path box: the map, which jumps to the moment the player stood nearest a click, and its key. */
export const pathView = (h: H, evaluator: Evaluator, track: Track, at: number): Html => {
	const map = place(bounds([], track.samples), WIDTH, HEIGHT);

	return h.div(
		[h.Class("pathbox")],
		[
			h.div(
				[h.Class("pathkey")],
				[`path · ${track.samples.length} samples · `, h.span([h.Class("start")], ["● start"]), " ■ end ", h.span([h.Class("death")], ["✕ death"]), " ", h.span([h.Class("ms")], ["◆ milestone"]), " ○ now"],
			),
			Canvas.view(
				{
					width: WIDTH * DENSITY,
					height: HEIGHT * DENSITY,
					className: "path",
					"shapes": [Canvas.Group({ scale: { x: DENSITY, y: DENSITY }, "shapes": pathDrawing(map, evaluator, track, at) })],
					onPointerDown: ({ x, y }) => {
						const block = map.toBlock(x / DENSITY, y / DENSITY);

						return Message.ClickedPath({ x: block.x, z: block.z });
					},
				},
				h,
			),
		],
	);
};
