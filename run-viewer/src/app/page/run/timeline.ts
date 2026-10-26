import { Option } from "effect";
import { Canvas } from "foldkit";
import type { Html, HtmlBuilder } from "foldkit/html";
import type { Scale } from "../../../view/scale.ts";
import type { Run } from "../../../wire.ts";
import { type Message, ScrubTimeline } from "./main.ts";
import { clockText } from "./steps.ts";

type H = HtmlBuilder<Message>;

interface Tick {
	readonly color: string;
	readonly top: number;
	readonly height: number;
	readonly width: number;
}

/** The agent lane's ticks by moment: grey for turns, white for events, blue for bash commands and programs, amber for looks. */
const TICKS: Readonly<Partial<Record<Run["moments"][number]["kind"], Tick>>> = {
	turn: { color: "#5e5e6d", top: 4, height: 16, width: 1 },
	event: { color: "#f0f0f2", top: 4, height: 16, width: 2 },
	look: { color: "#f2b865", top: 13, height: 9, width: 1.5 },
	bash: { color: "#7d9fd4", top: 2, height: 9, width: 1.5 },
	execution: { color: "#7d9fd4", top: 2, height: 9, width: 1.5 },
};

/** The agent lane's canvas is this many units wide whatever its width on the page. */
const LANE_UNITS = 1600;

const LANE_HEIGHT = 24;

/** Milestones closer than this share of the bar alternate between two heights so their names do not overlap. */
const CROWDED = 0.08;

const percent = (bar: Scale, at: number): string => `${bar.pos(at) * 100}%`;

const between = (bar: Scale, from: number, to: number) => ({ left: percent(bar, from), width: `calc(${percent(bar, to)} - ${percent(bar, from)})` });

/** The agent lane's ticks, the idle folds and the evaluator lane: milestones, deaths and the stretch with client frames. Pure in the run and the bar, so it is drawn again only when they change. */
export const lanesView = (h: H, run: Run, bar: Scale): ReadonlyArray<Html> => {
	const evaluator = run.evaluator;
	const deaths = evaluator?.track?.deaths ?? [];
	const clients = run.moments.filter((moment) => moment.kind === "client");

	const ticks = run.moments.flatMap((moment) =>
		Option.toArray(Option.fromUndefinedOr(TICKS[moment.kind])).map((tick) => Canvas.Rect({ x: bar.pos(moment.at) * LANE_UNITS, y: tick.top, width: tick.width, height: tick.height, fill: tick.color })),
	);

	const folds = bar.folds.map((fold) =>
		h.keyed("div")(`fold:${fold.start}`, [h.Class("fold"), h.Style(between(bar, fold.start, fold.end)), h.Title(`nothing happened for ${clockText(fold.end - fold.start)}`)], [`idle ${clockText(fold.end - fold.start)}`]),
	);

	const placed: Array<{ readonly name: string; readonly at: number; readonly low: boolean }> = [];

	for (const milestone of evaluator?.milestones ?? []) {
		const previous = placed.at(-1);
		const crowded = previous !== undefined && bar.pos(milestone.at) - bar.pos(previous.at) < CROWDED;

		placed.push({ ...milestone, low: crowded && !previous.low });
	}

	const strip = Option.all([Option.fromUndefinedOr(clients[0]), Option.fromUndefinedOr(clients.at(-1))]).pipe(
		Option.map(([first, last]) => h.div([h.Class("clients"), h.Style(between(bar, first.at, last.at)), h.Title("client frames the evaluator recorded")])),
	);

	const evaluatorLane = h.div(
		[h.Class("evallane")],
		[
			...Option.toArray(strip),
			...placed.map((mark) =>
				h.keyed("div")(`mark:${mark.name}:${mark.at}`, [h.Class(mark.low ? "mark low" : "mark"), h.Style({ left: percent(bar, mark.at) }), h.Title(`${clockText(mark.at - run.startedAt)} ${mark.name}`)], [mark.name.replaceAll("_", " ")]),
			),
			...deaths.map((at) => h.keyed("div")(`death:${at}`, [h.Class("died"), h.Style({ left: percent(bar, at) }), h.Title(`died at ${clockText(at - run.startedAt)}`)], ["✕"])),
		],
	);

	return [
		...folds,
		h.div([h.Class("agentlane")], [Canvas.view({ width: LANE_UNITS, height: LANE_HEIGHT, "shapes": ticks }, h)]),
		...(evaluator !== null || clients.length > 0 ? [evaluatorLane] : []),
	];
};

/** The timeline under the playhead: drag or tap anywhere on it to move there. */
export const tracksView = (h: H, lanes: Html, bar: Scale, playhead: number): Html =>
	h.div(
		[h.Class("tracks"), h.OnMount(ScrubTimeline())],
		[lanes, h.div([h.Class("fill"), h.Style({ width: percent(bar, playhead) })]), h.div([h.Class("playhead"), h.Style({ left: percent(bar, playhead) })])],
	);
