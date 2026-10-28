import { Option } from "effect";
import { Canvas } from "foldkit";
import type { Html, HtmlBuilder } from "foldkit/html";
import type { Scale } from "../../../view/scale.ts";
import type { Run } from "../../../wire.ts";
import { type Message, ScrubOverview, ScrubTimeline } from "./main.ts";
import { countWhile } from "./playback.ts";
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

const percent = (bar: Scale, at: number): string => `${Math.min(Math.max(bar.pos(at), 0), 1) * 100}%`;

const between = (bar: Scale, from: number, to: number) => ({ left: percent(bar, from), width: `calc(${percent(bar, to)} - ${percent(bar, from)})` });

const momentsIn = (run: Run, start: number, end: number): Run["moments"] =>
	run.moments.slice(
		countWhile(run, (at) => at < start),
		countWhile(run, (at) => at <= end),
	);

const ticksOf = (run: Run, bar: Scale) =>
	momentsIn(run, bar.start, bar.end).flatMap((moment) =>
		Option.toArray(Option.fromUndefinedOr(TICKS[moment.kind])).map((tick) =>
			Canvas.Rect({ x: bar.pos(moment.at) * LANE_UNITS, y: tick.top, width: tick.width, height: tick.height, fill: tick.color }),
		),
	);

/** The agent lane's ticks, the idle folds and the evaluator lane (milestones, deaths and the stretch with client frames) inside the window `bar`. Pure in the run and the window, so it is drawn again only when they change. */
export const lanesView = (h: H, run: Run, bar: Scale): ReadonlyArray<Html> => {
	const evaluator = run.evaluator;
	const inside = (at: number): boolean => at >= bar.start && at <= bar.end;
	const deaths = (evaluator?.track?.deaths ?? []).filter(inside);
	const clients = run.moments.filter((moment) => moment.kind === "client");

	const ticks = ticksOf(run, bar);

	const folds = bar.folds.map((fold) =>
		h.keyed("div")(
			`fold:${fold.start}`,
			[h.Class("fold"), h.Style(between(bar, fold.start, fold.end)), h.Title(`nothing happened for ${clockText(fold.end - fold.start)}`)],
			[h.span([], [`idle ${clockText(fold.end - fold.start)}`])],
		),
	);

	const placed: Array<{ readonly name: string; readonly at: number; readonly low: boolean }> = [];

	for (const milestone of (evaluator?.milestones ?? []).filter((mark) => inside(mark.at))) {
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
				h.keyed("div")(
					`mark:${mark.name}:${mark.at}`,
					[h.Class(mark.low ? "mark low" : "mark"), h.Style({ left: percent(bar, mark.at) }), h.Title(`${clockText(mark.at - run.startedAt)} ${mark.name}`)],
					[mark.name.replaceAll("_", " ")],
				),
			),
			...deaths.map((at) => h.keyed("div")(`death:${at}`, [h.Class("died"), h.Style({ left: percent(bar, at) }), h.Title(`died at ${clockText(at - run.startedAt)}`)], ["✕"])),
		],
	);

	return [...folds, h.div([h.Class("agentlane")], [Canvas.view({ width: LANE_UNITS, height: LANE_HEIGHT, "shapes": ticks }, h)]), ...(evaluator !== null || clients.length > 0 ? [evaluatorLane] : [])];
};

/** The timeline's window under the playhead: drag or tap anywhere on it to move there, turn the wheel over it to scroll it. The playhead is drawn only while it is inside the window. */
export const tracksView = (h: H, lanes: Html, shown: Scale, playhead: number): Html =>
	h.div(
		[h.Class("tracks"), h.OnMount(ScrubTimeline())],
		[
			lanes,
			h.div([h.Class("fill"), h.Style({ width: percent(shown, playhead) })]),
			...(playhead >= shown.start && playhead <= shown.end ? [h.div([h.Class("playhead"), h.Style({ left: percent(shown, playhead) })])] : []),
		],
	);

/** The agent lane's ticks over the whole run, small. Pure in the run and the bar. */
export const overviewTicksView = (h: H, run: Run, bar: Scale): Html => Canvas.view({ width: LANE_UNITS, height: LANE_HEIGHT, "shapes": ticksOf(run, bar) }, h);

/** The whole run under the window: the window is a box on it, and a press or drag on it moves the playhead there with the window around it. */
export const overviewView = (h: H, ticks: Html, bar: Scale, shown: Scale, playhead: number): Html =>
	h.div(
		[h.Class("overview"), h.Title("the whole run: press or drag to jump"), h.OnMount(ScrubOverview())],
		[ticks, h.div([h.Class("window"), h.Style(between(bar, shown.start, shown.end))]), h.div([h.Class("playhead"), h.Style({ left: percent(bar, playhead) })])],
	);
