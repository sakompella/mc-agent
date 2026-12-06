import { Match, Option, Predicate, Schema } from "effect";
import { CustomElement } from "foldkit";
import { createLazy, type Html, type HtmlBuilder } from "foldkit/html";
import { defineView } from "foldkit/submodel";
import { runRouter } from "../../route.ts";
import { memo } from "../../../view/memo.ts";
import { shownAt } from "../../../view/shown.ts";
import type { Run } from "../../../wire.ts";
import { FrameSource, Message, type Model, Shown, SPEEDS, Speed, spanOf, type Watch, ZOOMS, Zoom } from "./main.ts";
import { runListView } from "./run-list.ts";
import { sideView } from "./side.ts";
import { guiView } from "./gui.ts";
import { pathView, stayedAt } from "./path.ts";
import { endOf, reachedAt, timelineOf, windowAt } from "./playback.ts";
import { clockText, firstLine, frameUrl, timeView } from "./steps.ts";
import { lanesView, overviewTicksView, overviewView, tracksView } from "./timeline.ts";

type H = HtmlBuilder<Message>;

/** What the app shell puts on the page: its links and set toggles in the header, and the live client screens. */
export interface ViewInputs {
	readonly nav: () => Html;
	readonly lives: () => Html;
}

/** The 3D world round the players (`src/world/element.ts`). */
const runWorld = CustomElement.define({ tag: "run-world", properties: { run: Schema.String, at: Schema.Number }, events: {} });

const clientFrameUrl = (run: Run, image: string): string => `/api/runs/${encodeURIComponent(run.id)}/client-frames/${image}`;

const sizeText = (size: Run["frameSize"]): string => (size === null ? "" : `${size.width}×${size.height}`);

const firstAfter = <K extends Run["moments"][number]["kind"]>(run: Run, kind: K, at: number) =>
	Option.fromUndefinedOr(run.moments.find((moment): moment is Extract<Run["moments"][number], { readonly kind: K }> => moment.kind === kind && moment.at > at));

// HEADER

const thousands = (count: number): string =>
	count < 1000 ? String(count) : count < 1_000_000 ? `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k` : `${(count / 1_000_000).toFixed(count < 10_000_000 ? 1 : 0)}M`;

/** A turn's token counts; the agent logs whatever its provider reports, so a count it does not report is 0. */
const TokenCounts = Schema.Struct({
	input: Schema.optional(Schema.Number),
	output: Schema.optional(Schema.Number),
	cacheRead: Schema.optional(Schema.Number),
	cacheWrite: Schema.optional(Schema.Number),
});

const tokenCount = (tokens: Schema.Json, key: keyof typeof TokenCounts.Type): number =>
	Option.getOrElse(
		Option.flatMap(Schema.decodeUnknownOption(TokenCounts)(tokens), (counts) => Option.fromUndefinedOr(counts[key])),
		() => 0,
	);

const spent = new WeakMap<Run, ReadonlyArray<Extract<Run["moments"][number], { readonly kind: "turn" | "compaction" | "llm" }>>>();

/** The run's turns, compaction summaries and model calls from code, the moments that spend tokens. */
const spentOf = (run: Run) => memo(spent, run, ({ moments }) => moments.flatMap((moment) => (moment.kind === "turn" || moment.kind === "compaction" || moment.kind === "llm" ? [moment] : [])));

/**
 * Turns, compaction summaries, model calls from code, tokens and spend up to the playhead. Cache reads and writes are counted apart; a model priced at 0 reports 0, so a spend of 0 is not shown.
 * The spend is unknown once a counted moment's cost is, as a call of a model with no price records it. The spend per play-minute is that spend over the play time at the newest turn or summary counted; a run from before play time was recorded has none.
 */
const statsView = (h: H, run: Run, reached: number): Html => {
	const counted = spentOf(run).filter((moment) => moment.at <= reached);
	const sum = (pick: (moment: (typeof counted)[number]) => number): number => counted.reduce((total, moment) => total + pick(moment), 0);
	const turns = counted.filter((moment) => moment.kind === "turn").length;

	const subagents = Map.groupBy(
		counted.flatMap((moment) => (moment.kind === "turn" && moment.task !== null ? [moment.task] : [])),
		(task) => task,
	);

	const summaries = counted.filter((moment) => moment.kind === "compaction").length;
	const cost = sum((moment) => moment.cost ?? 0);
	const unknownCost = counted.some((moment) => moment.cost === null);
	const playedMs = Math.max(0, ...counted.flatMap((moment) => (moment.kind === "llm" || moment.playedMs === null ? [] : [moment.playedMs])));
	const stat = (name: string, value: string, title = ""): Html => h.span(title === "" ? [] : [h.Title(title)], [`${name} `, h.b([], [value])]);

	return h.div(
		[h.Class("stats")],
		[
			stat("turns", String(turns)),
			...(subagents.size > 0
				? [
						stat(
							"subagents",
							[...subagents].map(([task, replies]) => `${task} (${replies.length})`).join(", "),
							"each subagent the task tool started, with its turns so far; they are counted in the turns",
						),
					]
				: []),
			...(summaries > 0 ? [stat("compactions", String(summaries), "summary requests that shortened the agent's conversation; their tokens and spend are counted below")] : []),
			stat("AI calls from code", String(counted.length - turns - summaries), "model calls the agent's programs made, apart from its own turns"),
			h.span(
				[],
				[
					"tokens ",
					h.b([], [thousands(sum((moment) => tokenCount(moment.tokens, "input")))]),
					" in ",
					h.b([], [thousands(sum((moment) => tokenCount(moment.tokens, "output")))]),
					" out ",
					h.b([], [thousands(sum((moment) => tokenCount(moment.tokens, "cacheRead") + tokenCount(moment.tokens, "cacheWrite")))]),
					" cached",
				],
			),
			...(unknownCost ? [stat("spend", "unknown", "a model with no price was called, so what its calls cost is not known")] : cost > 0 ? [stat("spend", `$${cost.toFixed(2)}`)] : []),
			...(!unknownCost && cost > 0 && playedMs > 0
				? [stat("spend/play-min", `$${((cost * 60_000) / playedMs).toFixed(2)}`, "spend per minute of play, as of the newest turn: time paused for a rate limit is not play")]
				: []),
		],
	);
};

const whoView = (h: H, title: string, meta: string): Html =>
	h.button([h.Class("who"), h.Title("Pick a run"), h.OnClick(Message.ClickedWho())], [h.span([h.Class("t")], [title]), h.span([h.Class("m")], [meta])]);

const headerView = (h: H, inputs: ViewInputs, left: ReadonlyArray<Html>): Html => h.header([h.Class("top")], [...left, inputs.nav()]);

// FRAME

const imageView = (h: H, src: string, alt: string): Html => h.img([h.Class("shot"), h.Src(src), h.Alt(alt)]);

const nopic = (h: H, text: string): Html => h.span([h.Class("nopic")], [text]);

/** The frame at the playhead: the client's own screen when it is chosen, else the image the agent's model was last shown, or the newest observed frame with the last look in the corner, or the client's own screen when the agent saw nothing yet (a run with frames off). */
const frameView = (h: H, watch: Watch): Html => {
	const { run, playhead } = watch;
	const since = (at: number): string => clockText(at - run.startedAt);

	return FrameSource.match(watch.frame, {
		World: () => {
			const world = runWorld.withMessage(h);

			return h.div([h.Class("frame world")], [world([world.Run(run.id), world.At(playhead)])]);
		},
		Client: () =>
			h.div(
				[h.Class("frame client")],
				Option.match(shownAt(run, ["client"], playhead) === null ? Option.none() : Option.fromNullOr(shownAt(run, ["client"], playhead)), {
					onNone: () => [
						nopic(h, Option.match(firstAfter(run, "client", playhead), { onNone: () => "No client frames in this run.", onSome: (next) => `No client frame yet. The first is at ${since(next.at)}.` })),
					],
					onSome: (shown) => [imageView(h, clientFrameUrl(run, shown.image), "the client's own screen"), h.span([h.Class("cap client")], [`EVAL ONLY · the client's own screen · ${since(shown.at)}`])],
				}),
			),
		Agent: ({ picked }) => {
			const choice = Option.getOrNull(picked);

			return h.div(
				[h.Class("frame")],
				Option.match(Option.fromNullOr(shownAt(run, ["look", "frame"], playhead, choice)), {
					onNone: () =>
						Option.match(Option.fromNullOr(shownAt(run, ["client"], playhead)), {
							onNone: () => [
								nopic(
									h,
									Option.match(firstAfter(run, "look", playhead), {
										onNone: () => "The agent never looked at the game in this run.",
										onSome: (next) => `No look yet: the agent has not seen the game at ${since(playhead)}. First look at ${since(next.at)}.`,
									}),
								),
							],
							onSome: (shown) => [
								imageView(h, clientFrameUrl(run, shown.image), "the client's own screen"),
								h.span([h.Class("cap client")], [`EVAL ONLY · the client's own screen; the agent saw no frame here · ${since(shown.at)}`]),
							],
						}),
					onSome: (shown) => {
						if (shown.kind === "look")
							return [imageView(h, frameUrl(run, shown.image), "what the agent saw"), h.span([h.Class("cap look")], [`SEEN BY THE AGENT · ${since(shown.at)} · ${shown.via} ${shown.label}`])];
						const look = Option.fromNullOr(shownAt(run, ["look"], playhead, choice));

						return [
							imageView(h, frameUrl(run, shown.image), "a frame the broker observed"),
							h.span([h.Class("cap")], [`observed, not shown to the model · ${since(shown.at)}`]),
							...Option.toArray(Option.map(look, (last) => h.div([h.Class("inset")], [h.b([], ["last look"]), h.img([h.Src(frameUrl(run, last.image)), h.Alt("the last look")])]))),
						];
					},
				}),
			);
		},
	});
};

const nowStepView = (h: H, run: Run, reached: number): Html => {
	const moment = Option.fromUndefinedOr(
		run.moments.findLast(
			(candidate): candidate is Extract<Run["moments"][number], { readonly kind: "tool" | "words" | "event" }> =>
				candidate.at <= reached && (candidate.kind === "tool" || candidate.kind === "words" || candidate.kind === "event"),
		),
	);

	const text = Option.match(moment, {
		onNone: () => "Before the first step.",
		onSome: (shown) =>
			Match.value(shown).pipe(
				Match.discriminatorsExhaustive("kind")({
					tool: (tool) => `${tool.name} ${firstLine(JSON.stringify(tool.args))}`,
					words: (words) => firstLine(words.text || words.thinking),
					event: (event) => firstLine(event.text),
				}),
			),
	});

	return h.div([h.Class("nowstep")], [...Option.toArray(Option.map(moment, (shown) => timeView(h, run, shown.at))), h.span([h.Class("line")], [text])]);
};

/** The evaluator's facts under the frame, the client screen toggle and the path. All of it is privileged: the agent never saw it. */
const evaluatorView = (h: H, watch: Watch): ReadonlyArray<Html> => {
	const { run } = watch;
	const evaluator = run.evaluator;
	const clients = run.moments.some((moment) => moment.kind === "client");

	if (evaluator === null && !clients) return [];
	const track = Option.fromNullOr(evaluator?.track ?? null);
	const still = Option.flatMap(track, stayedAt);

	const facts =
		evaluator === null
			? []
			: [
					evaluator.task,
					evaluator.set ?? "",
					evaluator.deaths === null ? "" : `deaths ${evaluator.deaths}`,
					evaluator.leftRegionS === null ? "" : `left the region at ${clockText(evaluator.leftRegionS * 1000)}`,
					evaluator.pausedS ? `paused ${evaluator.pausedS} s` : "",
					...Option.toArray(Option.map(still, ({ x, z }) => `Did not move: stayed at x ${Math.floor(x)}, z ${Math.floor(z)}.`)),
				].filter((fact) => fact !== "");

	const shows = (source: FrameSource["_tag"]): boolean => watch.frame._tag === source;
	const moved = Option.filter(track, (shown) => shown.samples.length > 0 && Option.isNone(still));

	return [
		h.div(
			[h.Class("evalrow")],
			[
				h.div(
					[h.Class("evalfacts")],
					[
						h.span([h.Class("tag"), h.Title("Evaluator data: the agent never saw it")], ["EVAL ONLY"]),
						...(clients
							? [
									h.button(
										[
											h.Class(shows("Client") ? "clienttoggle on" : "clienttoggle"),
											h.Title("Show the client's own screen, which the evaluator recorded and the agent never saw"),
											h.OnClick(Message.ToggledClientScreen()),
										],
										["client screen"],
									),
								]
							: []),
						h.button(
							[
								h.Class(shows("World") ? "clienttoggle on" : "clienttoggle"),
								h.Title("Show the world round the players in 3D, with their paths, from the server's telemetry and world files; the agent never saw it"),
								h.OnClick(Message.ToggledWorld()),
							],
							["3D world"],
						),
						h.button(
							[
								h.Class(Predicate.isTagged(watch.gui, "Off") ? "clienttoggle" : "clienttoggle on"),
								h.Title("Show the player's GUI under the frame: the open screen, the inventory, the cursor and the hotbar slot, from the run's replay; the agent never saw it"),
								h.OnClick(Message.ToggledGui()),
							],
							["GUI"],
						),
						...facts.map((fact) => h.keyed("span")(fact, [], [fact])),
					],
				),
				...(evaluator === null ? [] : Option.toArray(Option.map(moved, (shown) => pathView(h, evaluator, shown, watch.playhead)))),
			],
		),
	];
};

const LATENCY_STAGES: ReadonlyArray<readonly [stage: string, label: string]> = [
	["sdk_to_broker", "sdk→broker"],
	["broker_to_bridge", "broker→bridge"],
	["bridge_to_mod", "bridge→mod"],
	["mod_to_tick", "mod→tick"],
	["tick_to_answer", "tick→answer"],
	["tick_to_frame", "tick→frame"],
	["action_to_frame", "action→frame"],
	["observe", "observe"],
	["frame_age", "frame age"],
	["tick_interval", "tick"],
	["fps", "fps"],
];

/** The run's latency per stage, p50/p90/p99, in ms but for fps. */
const latencyView = (h: H, run: Run): ReadonlyArray<Html> => {
	const shown = LATENCY_STAGES.flatMap(([stage, label]) => {
		const at = run.latency[stage];

		return at === undefined ? [] : [`${label} ${at.p50}/${at.p90}/${at.p99}`];
	});

	if (shown.length === 0) return [];

	return [
		h.div(
			[h.Class("latencyrow"), h.Title("p50/p90/p99 over the run's game actions and observations, in ms (fps in frames per second)")],
			[h.span([h.Class("tag")], ["LATENCY"]), ...shown.map((text) => h.keyed("span")(text, [], [text]))],
		),
	];
};

// TIMELINE

const lanes = createLazy();

const lanesOf = (h: H, run: Run, end: number, windowStart: number, span: number): Html => h.div([h.Class("lanes")], lanesView(h, run, windowAt(run, end, windowStart, span)));

const overviewTicks = createLazy();

const overviewTicksOf = (h: H, run: Run, end: number): Html => overviewTicksView(h, run, timelineOf(run, end));

const zoomText = (zoom: Zoom): string => (zoom === "all" ? "whole run" : zoom < 60 ? `${zoom} min` : `${zoom / 60} h`);

const outcomeView = (h: H, run: Run): Html => {
	const evaluator = run.evaluator;

	if (evaluator === null) return h.span([h.Class("outcome")], [""]);

	return evaluator.done
		? h.span([h.Class("outcome done")], [`done in ${clockText((evaluator.timeToDoneS ?? 0) * 1000)}`])
		: h.span([h.Class("outcome")], [`${evaluator.end === "time" ? "out of time" : evaluator.end} at ${clockText(evaluator.runS * 1000)}`]);
};

const timelineView = (h: H, model: Model, watch: Watch): Html => {
	const { run } = watch;
	const end = endOf(run, model.now);
	const bar = timelineOf(run, model.now);
	const span = spanOf(model.zoom);
	const shown = windowAt(run, model.now, watch.windowStart, span);
	const hasEvaluatorLane = run.evaluator !== null || run.moments.some((moment) => moment.kind === "client");

	return h.footer(
		[h.Class(["timeline", ...(hasEvaluatorLane ? ["with-eval"] : []), ...(run.resources.length > 0 ? ["with-res"] : [])].join(" "))],
		[
			h.div(
				[h.Class("controls")],
				[
					h.button([h.Class("play"), h.Title("Play or pause (space)"), h.OnClick(Message.ClickedPlay())], [watch.playing ? "❚❚" : "▶"]),
					h.select(
						[h.Class("speed"), h.Title("Playback speed"), h.OnChange((value) => Message.ChoseSpeed({ speed: Option.getOrElse(Schema.decodeUnknownOption(Speed)(Number(value)), () => model.speed) }))],
						SPEEDS.map((speed) => h.keyed("option")(String(speed), [h.Value(String(speed)), h.Selected(speed === model.speed)], [`${speed}×`])),
					),
					h.select(
						[
							h.Class("zoom"),
							h.Title("How much of the run the timeline shows; scroll it with the wheel or the arrow keys"),
							h.OnChange((value) => Message.ChoseZoom({ zoom: Option.getOrElse(Schema.decodeUnknownOption(Zoom)(value === "all" ? value : Number(value)), () => model.zoom) })),
						],
						ZOOMS.map((zoom) => h.keyed("option")(String(zoom), [h.Value(String(zoom)), h.Selected(zoom === model.zoom)], [zoomText(zoom)])),
					),
					...(isLiveRun(run) && (!watch.following || watch.scrolledAway)
						? [h.button([h.Class("followlive"), h.Title("Go to the live end and follow it"), h.OnClick(Message.ClickedFollowLive())], ["follow live"])]
						: []),
					h.span([h.Class("clock")], [clockText(watch.playhead - run.startedAt), h.small([], [` / ${clockText(end - run.startedAt)}`])]),
				],
			),
			h.span([h.Class("lanelbl")], ["AGENT"]),
			tracksView(h, lanes(lanesOf, [h, run, end, shown.start, span]), shown, watch.playhead),
			outcomeView(h, run),
			...(hasEvaluatorLane ? [h.span([h.Class("lanelbl eval")], ["EVAL"])] : []),
			...(run.resources.length > 0 ? [h.span([h.Class("lanelbl res")], ["RES"])] : []),
			...(shown === bar ? [] : [h.span([h.Class("lanelbl run")], ["RUN"]), overviewView(h, overviewTicks(overviewTicksOf, [h, run, end]), bar, shown, watch.playhead)]),
		],
	);
};

// PAGE

const watchView = (h: H, model: Model, watch: Watch, inputs: ViewInputs): Html => {
	const { run } = watch;
	const reached = reachedAt(run, watch.playhead);
	const meta = [run.id, run.model ?? "", run.set ?? "", sizeText(run.frameSize)].filter((part) => part !== "").join(" · ");

	return h.div(
		[h.Class("page run")],
		[
			headerView(h, inputs, [
				whoView(h, run.objective ?? run.id, `${meta} ▾`),
				statsView(h, run, reached),
				h.span([h.Class(isLiveRun(run) ? "badge live" : "badge replay")], [isLiveRun(run) ? "LIVE" : "REPLAY"]),
			]),
			h.section(
				[h.Class("stage")],
				[...segmentsView(h, run), h.div([h.Class("framebox")], [frameView(h, watch)]), nowStepView(h, run, reached), ...evaluatorView(h, watch), ...guiView(h, watch), ...latencyView(h, run)],
			),
			timelineView(h, model, watch),
			sideView(h, model, watch, reached),
			inputs.lives(),
			...(model.picking ? [h.div([h.Class("picker")], [runListView(h, model, Option.some(run.id))])] : []),
		],
	);
};

const segmentLink = (h: H, label: string, id: string): Html => h.a([h.Href(runRouter({ run: Option.some(id), t: Option.none() }))], [`${label} ${id}`]);

/** Links to the segments either side of this one, when the run was continued. */
const segmentsView = (h: H, run: Run): ReadonlyArray<Html> =>
	run.segment === null && run.nextSegment === null
		? []
		: [
				h.nav(
					[h.Class("segments")],
					[
						h.span([], [run.segment === null ? "segment 1" : `segment ${run.segment.index + 1}`]),
						...(run.segment === null ? [] : [segmentLink(h, "continues", run.segment.previous)]),
						...(run.nextSegment === null ? [] : [segmentLink(h, "continued in", run.nextSegment)]),
					],
				),
			];

const isLiveRun = (run: Run): boolean => run.status === "running";

/** The run page: the run list when no run is open, else the frame, the evaluator's row, the timeline and the tabs. */
export const view = defineView<Model, Message, ViewInputs>((model, inputs, h) =>
	Shown.match(model.shown, {
		NoRun: () => h.div([h.Class("page list")], [headerView(h, inputs, [whoView(h, "Pick a run", "every programming-agent run, newest first")]), inputs.lives(), runListView(h, model, Option.none())]),
		Opening: ({ id }) => h.div([h.Class("page list")], [headerView(h, inputs, [whoView(h, id, "loading ▾")]), inputs.lives(), h.p([h.Class("none")], [`Loading ${id}.`])]),
		Refused: ({ id, error }) =>
			h.div(
				[h.Class("page list")],
				[
					headerView(h, inputs, [whoView(h, id, "not opened ▾")]),
					inputs.lives(),
					h.p([h.Class("err")], [`The run did not open: ${error}`]),
					...(model.picking ? [runListView(h, model, Option.none())] : []),
				],
			),
		Open: ({ watch }) => watchView(h, model, watch, inputs),
	}),
);
