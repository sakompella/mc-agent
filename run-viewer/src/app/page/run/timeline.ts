import { Option } from "effect";
import { Canvas } from "foldkit";
import type { Html, HtmlBuilder } from "foldkit/html";
import type { Scale } from "../../../view/scale.ts";
import type { ResourcePoint, Run } from "../../../wire.ts";
import type { Message } from "./main.ts";
import { ScrubOverview, ScrubTimeline } from "./mount.ts";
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

const RESOURCES_HEIGHT = 30;

/** A server tick or a client loop cycle slower than these is marked on the resources lane. */
const SLOW_TICK_MS = 50;

const SLOW_LOOP_MS = 100;

/** Samples further apart than this are not joined by the lane's lines. */
const SAMPLE_GAP_MS = 3000;

export const RESOURCE_COLORS = { client: "#7fc98f", server: "#f2a65a", fps: "#7d9fd4", overloaded: "rgba(224, 92, 92, 0.2)", spike: "#e05c5c" } as const;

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

/** A line through the samples' `value`s, a share of the lane's height, broken where a value is missing or samples are far apart. */
const lineOf = (points: ReadonlyArray<ResourcePoint>, bar: Scale, value: (point: ResourcePoint) => number | null, color: string) => {
	const instructions: Array<Canvas.PathInstruction> = [];
	let last: number | undefined;

	for (const point of points) {
		const share = value(point);

		if (share === null) {
			last = undefined;
			continue;
		}

		const at = { x: bar.pos(point.at) * LANE_UNITS, y: RESOURCES_HEIGHT - 1 - Math.min(Math.max(share, 0), 1) * (RESOURCES_HEIGHT - 2) };

		instructions.push(last !== undefined && point.at - last <= SAMPLE_GAP_MS ? Canvas.LineTo(at) : Canvas.MoveTo(at));
		last = point.at;
	}

	return Canvas.Path({ instructions, stroke: color, lineWidth: 1.5 });
};

/**
 * The resources lane inside the window: the client's and the server's CPU against the most either used in it, the client's loop rate
 * (its drawn rate from a mod without one) against its highest, the seconds the host's load was above its CPU count shaded, and a mark
 * at each second with a server tick or a client loop cycle slower than SLOW_TICK_MS or SLOW_LOOP_MS.
 */
export const resourceDrawing = (points: ReadonlyArray<ResourcePoint>, bar: Scale) => {
	const shown = points.filter((point) => point.at >= bar.start && point.at <= bar.end);
	const cores = Math.max(1, ...shown.flatMap((point) => [point.client ?? 0, point.server ?? 0]));
	const rate = (point: ResourcePoint): number | null => point.loopFps ?? point.fps;
	const fastest = Math.max(1, ...shown.map((point) => rate(point) ?? 0));
	const second = Math.max(LANE_UNITS / Math.max((bar.end - bar.start) / 1000, 1), 1);
	const x = (point: ResourcePoint): number => bar.pos(point.at) * LANE_UNITS;
	const slow = (point: ResourcePoint): boolean => (point.tickMs ?? 0) > SLOW_TICK_MS || (point.loopMsMax ?? 0) > SLOW_LOOP_MS;

	return [
		...shown.flatMap((point) => (point.load > 1 ? [Canvas.Rect({ x: x(point) - second, y: 0, width: second, height: RESOURCES_HEIGHT, fill: RESOURCE_COLORS.overloaded })] : [])),
		lineOf(shown, bar, (point) => (point.client === null ? null : point.client / cores), RESOURCE_COLORS.client),
		lineOf(shown, bar, (point) => (point.server === null ? null : point.server / cores), RESOURCE_COLORS.server),
		lineOf(
			shown,
			bar,
			(point) => {
				const each = rate(point);

				return each === null ? null : each / fastest;
			},
			RESOURCE_COLORS.fps,
		),
		...shown.flatMap((point) => (slow(point) ? [Canvas.Rect({ x: x(point) - 1, y: 0, width: 2, height: 7, fill: RESOURCE_COLORS.spike })] : [])),
	];
};

const RESOURCES_TITLE =
	"resources the evaluator sampled: client CPU (green) and server CPU (orange) against the most either used here, the client's loop fps (blue), shaded where the host's load was above its CPU count, red marks at a server tick over 50 ms or a client loop cycle over 100 ms";

/** The agent lane's ticks, the idle folds, the evaluator lane (milestones, deaths and the stretch with client frames) and the resources lane inside the window `bar`. Pure in the run and the window, so it is drawn again only when they change. */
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

	const resourcesLane = h.div([h.Class("reslane"), h.Title(RESOURCES_TITLE)], [Canvas.view({ width: LANE_UNITS, height: RESOURCES_HEIGHT, "shapes": resourceDrawing(run.resources, bar) }, h)]);

	return [
		...folds,
		h.div([h.Class("agentlane")], [Canvas.view({ width: LANE_UNITS, height: LANE_HEIGHT, "shapes": ticks }, h)]),
		...(evaluator !== null || clients.length > 0 ? [evaluatorLane] : []),
		...(run.resources.length > 0 ? [resourcesLane] : []),
	];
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
