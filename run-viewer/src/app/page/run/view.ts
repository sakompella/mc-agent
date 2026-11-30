import { Match, Option, Predicate, Schema } from "effect";
import { AsyncData, CustomElement } from "foldkit";
import { createLazy, type Html, type HtmlBuilder } from "foldkit/html";
import { defineView } from "foldkit/submodel";
import { runRouter } from "../../route.ts";
import { markdownView } from "../../../view/markdown.ts";
import { memo } from "../../../view/memo.ts";
import { continuations, groupSegments } from "../../../view/segments.ts";
import { papercutView } from "../../../view/papercut.ts";
import { shownAt } from "../../../view/shown.ts";
import type { Papercut, Run, RunSummary, Summaries } from "../../../wire.ts";
import { FrameSource, Message, type Model, Shown, SPEEDS, Speed, spanOf, type Tab, type Watch, ZOOMS, Zoom } from "./main.ts";
import { KeepInView } from "./mount.ts";
import { guiView } from "./gui.ts";
import { pathView, stayedAt } from "./path.ts";
import { endOf, reachedAt, timelineOf, windowAt } from "./playback.ts";
import { clockText, firstLine, frameUrl, stepsView, timeView } from "./steps.ts";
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
 * Turns, compaction summaries, model calls from code, tokens and spend up to the playhead. Cache reads and writes are counted apart; a spend of 0 is a route priced at 0, so it is not shown.
 * The spend per play-minute is that spend over the play time at the newest turn or summary counted; a run from before play time was recorded has none.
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
	const cost = sum((moment) => moment.cost);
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
			...(cost > 0 ? [stat("spend", `$${cost.toFixed(2)}`)] : []),
			...(cost > 0 && playedMs > 0
				? [stat("spend/play-min", `$${((cost * 60_000) / playedMs).toFixed(2)}`, "spend per minute of play, as of the newest turn: time paused for a rate limit is not play")]
				: []),
		],
	);
};

const whoView = (h: H, title: string, meta: string): Html =>
	h.button([h.Class("who"), h.Title("Pick a run"), h.OnClick(Message.ClickedWho())], [h.span([h.Class("t")], [title]), h.span([h.Class("m")], [meta])]);

const headerView = (h: H, inputs: ViewInputs, left: ReadonlyArray<Html>): Html => h.header([h.Class("top")], [...left, inputs.nav()]);

// RUN LIST

const resultText = (summary: RunSummary): string => (summary.done === true ? `done ${clockText((summary.timeToDoneS ?? 0) * 1000)}` : (summary.end ?? summary.status));

const idText = (summary: RunSummary, later: number): string =>
	summary.segment === null ? (later > 0 ? `${summary.id} · ${later + 1} segments` : summary.id) : `segment ${summary.segment.index + 1} · ${summary.id}`;

const runRow = (h: H, summary: RunSummary, current: Option.Option<string>, later: number): Html =>
	h.keyed("a")(
		summary.id,
		[
			h.Class([Option.contains(current, summary.id) ? "run on" : "run", summary.segment === null ? "" : "segment"].join(" ").trim()),
			h.Href(runRouter({ run: Option.some(summary.id), t: Option.none() })),
		],
		[
			h.span([h.Class("started")], [new Date(summary.startedAt).toLocaleString()]),
			h.span([h.Class("id")], [idText(summary, later)]),
			h.span([h.Class("task")], [summary.task ?? summary.objective ?? ""]),
			h.span([h.Class("set")], [summary.set ?? ""]),
			h.span([h.Class("size")], [summary.frameSize === null ? "" : `${summary.frameSize.width}x${summary.frameSize.height}`]),
			summary.status === "running" ? h.span([h.Class("result lv")], ["LIVE"]) : h.span([h.Class("result")], [resultText(summary)]),
		],
	);

const runRows = (h: H, runs: ReadonlyArray<RunSummary>, current: Option.Option<string>): ReadonlyArray<Html> =>
	groupSegments(runs).map((summary) => runRow(h, summary, current, continuations(runs, summary.id)));

const runListView = (h: H, model: Model, current: Option.Option<string>): Html =>
	h.div(
		[h.Class("runlist")],
		AsyncData.match(model.runs, {
			onIdle: () => [h.p([h.Class("none")], ["Loading the runs."])],
			onLoading: () => [h.p([h.Class("none")], ["Loading the runs."])],
			onRefreshing: (runs) => runRows(h, runs, current),
			onFailure: (error) => [h.p([h.Class("err")], [`The runs did not load: ${error}`])],
			onStale: ({ data }) => runRows(h, data, current),
			onSuccess: (runs) =>
				(runs.length > 0
					? [
							h.div(
								[h.Class("runhead")],
								["STARTED", "RUN", "TASK", "SET", "FRAME", "RESULT"].map((name) => h.keyed("span")(name, [], [name])),
							),
						]
					: [h.p([h.Class("none")], ["No runs yet."])]
				).concat(runRows(h, runs, current)),
		}),
	);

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

// SIDE

const TABS: ReadonlyArray<Tab> = ["steps", "story", "looks", "papercuts"];

const TAB_NAMES: Readonly<Record<Tab, string>> = { steps: "Steps", story: "Story", looks: "Looks", papercuts: "Papercuts" };

/** The line that says the text is a model's summary, with the run's summary spend and what is still to come. */
export const summaryStatus = (summaries: Summaries): string => {
	const tokens = `${((summaries.spend.inputTokens + summaries.spend.outputTokens) / 1000).toFixed(1)}k of ${(summaries.capTokens / 1000).toFixed(0)}k tokens`;

	const state =
		summaries.state === "off"
			? "summaries off: no openai endpoint"
			: summaries.state === "capped"
				? `token cap reached, ${summaries.pending} not summarized`
				: summaries.pending > 0
					? `${summaries.pending} to come`
					: "";

	return [`summaries by ${summaries.model}, not the agent`, `${summaries.spend.calls} calls`, tokens, state, summaries.error === null ? "" : `last call failed: ${summaries.error}`]
		.filter((part) => part !== "")
		.join(" · ");
};

const stepList = createLazy();

const openSets = new WeakMap<ReadonlyArray<string>, ReadonlySet<string>>();

const gistMaps = new WeakMap<Summaries, ReadonlyMap<string, string>>();

const NO_GISTS: ReadonlyMap<string, string> = new Map();

/** The unfolded steps and the summary lines by call, the same objects for as long as `open` and the summaries are, so the step rows can tell they did not change. */
const openSet = (open: ReadonlyArray<string>): ReadonlySet<string> => memo(openSets, open, (keys) => new Set(keys));

const gistsOf = (summaries: Summaries): ReadonlyMap<string, string> => memo(gistMaps, summaries, (shown) => new Map(shown.calls.map((line) => [line.call, line.text] as const)));

const stepListOf = (h: H, run: Run, reached: number, open: ReadonlyArray<string>, summaries: Option.Option<Summaries>): Html =>
	stepsView(h, run, reached, openSet(open), Option.match(summaries, { onNone: () => NO_GISTS, onSome: gistsOf }));

/** What the Story tab says above its paragraphs, or instead of them: summaries off, the cap reached, the last call failed, or how many windows are summarized while none is shown yet. */
export const storyNotice = (summaries: Summaries): Option.Option<string> => {
	if (summaries.state === "off") return Option.some("Summaries are off.");

	if (summaries.error !== null) return Option.some(`The last summary call failed: ${summaries.error}. ${summaries.pending} to come.`);

	if (summaries.state === "capped") return Option.some(`The token cap is reached: ${summaries.pending} not summarized.`);

	if (summaries.stories.length > 0) return Option.none();

	const { answered, total } = summaries.storyProgress;

	return Option.some(total > answered ? `Summarizing the story: ${answered} of ${total}.` : "No story yet: a paragraph comes at a natural break in the run, at most one a minute.");
};

const story = createLazy();

const storyOf = (h: H, run: Run, reached: number, summaries: Option.Option<Summaries>): Html =>
	h.div(
		[h.Class("pane story")],
		Option.match(summaries, {
			onNone: () => [h.p([h.Class("none")], ["Loading the summaries."])],
			onSome: (shown) => [
				...Option.toArray(Option.map(storyNotice(shown), (notice) => h.p([h.Class(shown.error === null ? "none" : "none err")], [notice]))),
				...shown.stories.map((paragraph) => {
					const inside = paragraph.start < reached && reached <= paragraph.end;
					const tone = paragraph.start >= reached ? "sum future" : inside ? "sum now" : "sum";

					return h.keyed("div")(
						`story:${paragraph.start}`,
						[h.Class(tone)],
						[
							...(inside ? [h.i([h.Class("marker"), h.OnMount(KeepInView())])] : []),
							timeView(h, run, paragraph.start, `${clockText(paragraph.start - run.startedAt)}–${clockText(paragraph.end - run.startedAt)}`),
							h.div([h.Class("text md")], markdownView(h, paragraph.text)),
						],
					);
				}),
			],
		}),
	);

const looksGrid = createLazy();

const looksOf = (h: H, run: Run, reached: number, picked: Option.Option<string>): Html => {
	const looks = run.moments.flatMap((moment) => (moment.kind === "look" ? [moment] : []));
	const shown = Option.fromNullOr(shownAt(run, ["look"], reached, Option.getOrNull(picked)));

	return h.div(
		[h.Class("pane looks")],
		looks.length === 0
			? [h.p([h.Class("none")], ["The agent never looked at the game in this run."])]
			: looks.map((look) =>
					h.keyed("figure")(
						`${look.at}:${look.image}:${look.label}`,
						[
							h.Class([look.at > reached ? "future" : "", Option.exists(shown, (on) => on.at === look.at && on.image === look.image) ? "on" : ""].join(" ").trim()),
							h.OnClick(Message.ClickedLook({ at: look.at, image: look.image })),
						],
						[h.img([h.Loading("lazy"), h.Alt(""), h.Src(frameUrl(run, look.image))]), h.figcaption([], [`${clockText(look.at - run.startedAt)} · ${look.label || look.via}`])],
					),
				),
	);
};

const papercutsOf = (h: H, run: Run, papercuts: ReadonlyArray<Papercut>): Html =>
	h.div(
		[h.Class("pane papercuts")],
		papercuts.length === 0
			? [h.p([h.Class("none")], ["No papercuts filed in this run."])]
			: papercuts.toReversed().map((item) => papercutView(h, item, timeView(h, run, run.startedAt + item.offsetS * 1000, clockText(item.offsetS * 1000)))),
	);

const tabLabel = (tab: Tab, watch: Watch): string => {
	const count = Match.value(tab).pipe(
		Match.when("looks", () => watch.run.moments.filter((moment) => moment.kind === "look").length),
		Match.when("papercuts", () => watch.papercuts.length),
		Match.orElse(() => 0),
	);

	return count > 0 ? `${TAB_NAMES[tab]} ${count}` : TAB_NAMES[tab];
};

const sideView = (h: H, model: Model, watch: Watch, reached: number): Html => {
	const { run } = watch;
	const picked = FrameSource.match(watch.frame, { Agent: ({ picked: look }) => look, Client: () => Option.none<string>(), World: () => Option.none<string>() });

	const pane: Readonly<Record<Tab, () => Html>> = {
		steps: () => stepList(stepListOf, [h, run, reached, watch.open, watch.summaries]),
		story: () => story(storyOf, [h, run, reached, watch.summaries]),
		looks: () => looksGrid(looksOf, [h, run, reached, picked]),
		papercuts: () => papercutsOf(h, run, watch.papercuts),
	};

	const meta = model.tab === "steps" || model.tab === "story" ? Option.map(watch.summaries, summaryStatus) : Option.none();

	return h.section(
		[h.Class("side")],
		[
			h.div(
				[h.Class("sidehead")],
				[
					h.div(
						[h.Class("tabs"), h.Role("tablist")],
						TABS.map((tab) =>
							h.keyed("button")(tab, [h.Class(tab === model.tab ? "on" : ""), h.Role("tab"), h.AriaSelected(tab === model.tab), h.OnClick(Message.ChoseTab({ tab }))], [tabLabel(tab, watch)]),
						),
					),
					h.span([h.Class("summeta")], [Option.getOrElse(meta, () => "")]),
				],
			),
			pane[model.tab](),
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
