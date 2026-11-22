import { Clock, Duration, Effect, Option, Predicate, Queue, Schema, Stream } from "effect";
import { AsyncData, Command, Mount, Subscription, Update } from "foldkit";
import { defineMessageUnion } from "foldkit/message";
import { defineTaggedUnion } from "foldkit/schema";
import { modifyFields } from "foldkit/struct";
import { dragPlaces, type Frames } from "../../../view/coalesce.ts";
import { GuiTimeline, Papercuts, Run, RunSummaries, Summaries } from "../../../wire.ts";
import { centredAt, endOf, isLive, keptInView, played, scrolled, timelineOf, windowAt } from "./playback.ts";

// MODEL

export const Tab = Schema.Literals(["steps", "story", "looks", "papercuts"]);

export type Tab = typeof Tab.Type;

export const SPEEDS = [1, 2, 5, 10, 30] as const;

export const Speed = Schema.Literals(SPEEDS);

export type Speed = typeof Speed.Type;

/** How much of the run the timeline shows at once, in minutes of shown time, or all of it. */
export const ZOOMS = [2, 10, 30, 60, 120, "all"] as const;

export const Zoom = Schema.Literals(ZOOMS);

export type Zoom = typeof Zoom.Type;

export const spanOf = (zoom: Zoom): number => (zoom === "all" ? Infinity : zoom * 60_000);

/** What the frame shows: the agent's frames, with the look picked from a step or the looks grid when several share a time, the client's own screen as the evaluator recorded it, or the 3D world round the players. */
export const FrameSource = defineTaggedUnion({ Agent: { picked: Schema.Option(Schema.String) }, Client: {}, World: {} });

export type FrameSource = typeof FrameSource.Type;

/** The panel of the player's GUI under the frame, from the run's replay: off, being fetched, shown, or refused with the server's reason. */
export const GuiPanel = defineTaggedUnion({ Off: {}, Loading: {}, Shown: { timeline: GuiTimeline }, Refused: { error: Schema.String } });

export type GuiPanel = typeof GuiPanel.Type;

/** An open run and how it is being watched. The playhead, the start of the timeline's window and `now` are milliseconds since the epoch; `scrolledAway` holds the window where it was scrolled to, whatever the playhead does, until the next seek, play or zoom; `open` holds the keys of the unfolded steps. */
export const Watch = Schema.Struct({
	run: Run,
	etag: Schema.Option(Schema.String),
	playhead: Schema.Number,
	windowStart: Schema.Number,
	scrolledAway: Schema.Boolean,
	playing: Schema.Boolean,
	following: Schema.Boolean,
	open: Schema.Array(Schema.String),
	frame: FrameSource,
	gui: GuiPanel,
	summaries: Schema.Option(Summaries),
	papercuts: Papercuts,
});

export type Watch = typeof Watch.Type;

/** The run the page shows: none (the run list), one being fetched to open at `t` seconds, one the server refused, or one open. */
export const Shown = defineTaggedUnion({
	NoRun: {},
	Opening: { id: Schema.String, t: Schema.Option(Schema.Finite) },
	Refused: { id: Schema.String, error: Schema.String },
	Open: { watch: Watch },
});

export type Shown = typeof Shown.Type;

export const RunList = AsyncData.Schema(RunSummaries, Schema.String);

export const Model = Schema.Struct({ runs: RunList.schema, picking: Schema.Boolean, speed: Speed, zoom: Zoom, tab: Tab, now: Schema.Number, shown: Shown });

export type Model = typeof Model.Type;

// MESSAGE

export const Message = defineMessageUnion({
	ClickedWho: {},
	LoadedRuns: { runs: RunSummaries },
	FailedRuns: { error: Schema.String },
	LoadedRun: { run: Run, etag: Schema.Option(Schema.String) },
	KeptRun: { id: Schema.String },
	FailedRun: { id: Schema.String, error: Schema.String },
	LoadedSummaries: { id: Schema.String, summaries: Summaries },
	LoadedPapercuts: { id: Schema.String, papercuts: Papercuts },
	FailedRecords: { id: Schema.String, error: Schema.String },
	Ticked: { now: Schema.Number, elapsed: Schema.Number },
	Polled: {},
	ClickedPlay: {},
	ClickedFollowLive: {},
	PressedSpace: {},
	ChoseSpeed: { speed: Speed },
	ChoseZoom: { zoom: Zoom },
	ScrubbedTo: { fraction: Schema.Number },
	ScrubbedOverview: { fraction: Schema.Number },
	ScrolledWindow: { by: Schema.Number },
	ClickedTime: { at: Schema.Number },
	ClickedLook: { at: Schema.Number, image: Schema.String },
	ClickedPath: { x: Schema.Number, z: Schema.Number },
	ToggledStep: { key: Schema.String, open: Schema.Boolean },
	ChoseTab: { tab: Tab },
	ToggledClientScreen: {},
	ToggledWorld: {},
	ToggledGui: {},
	LoadedGui: { id: Schema.String, timeline: GuiTimeline },
	FailedGui: { id: Schema.String, error: Schema.String },
	CompletedKeepInView: {},
});

export type Message = typeof Message.Type;

// COMMAND

class RequestFailed extends Schema.TaggedError<RequestFailed>()("RequestFailed", { reason: Schema.String }) {}

const answer = (url: string, headers: Readonly<Record<string, string>> = {}) =>
	Effect.tryPromise({ try: () => fetch(url, { headers }), catch: (error) => new RequestFailed({ reason: String(error) }) });

const body = <A, I>(schema: Schema.Codec<A, I>, response: Response) =>
	Effect.tryPromise({ try: () => response.text(), catch: (error) => new RequestFailed({ reason: String(error) }) }).pipe(
		Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(schema))),
		Effect.mapError((error) => new RequestFailed({ reason: String(error) })),
	);

const refused = (response: Response) => Effect.promise(() => response.text()).pipe(Effect.flatMap((reason) => Effect.fail(new RequestFailed({ reason: `${response.status}: ${reason}` }))));

const decoded = <A, I>(schema: Schema.Codec<A, I>, url: string) => answer(url).pipe(Effect.flatMap((response) => (response.ok ? body(schema, response) : refused(response))));

const runUrl = (id: string): string => `/api/runs/${encodeURIComponent(id)}`;

export const LoadRuns = Command.define("LoadRuns", {
	messages: [Message.LoadedRuns, Message.FailedRuns],
	execute: decoded(RunSummaries, "/api/runs").pipe(
		Effect.map((runs) => Message.LoadedRuns({ runs })),
		Effect.catch((error) => Effect.succeed(Message.FailedRuns({ error: error.reason }))),
	),
});

/** The run, or `KeptRun` when it is unchanged since the answer whose ETag is `etag`. */
export const LoadRun = Command.define("LoadRun", {
	args: { id: Schema.String, etag: Schema.Option(Schema.String) },
	messages: [Message.LoadedRun, Message.KeptRun, Message.FailedRun],
	execute: ({ id, etag }) =>
		Effect.gen(function* () {
			const response = yield* answer(runUrl(id), Option.match(etag, { onNone: () => ({}), onSome: (tag) => ({ "If-None-Match": tag }) }));

			if (response.status === 304) return Message.KeptRun({ id });

			if (!response.ok) return yield* refused(response);
			const run = yield* body(Run, response);

			return Message.LoadedRun({ run, etag: Option.fromNullOr(response.headers.get("ETag")) });
		}).pipe(Effect.catch((error) => Effect.succeed(Message.FailedRun({ id, error: error.reason })))),
});

export const LoadSummaries = Command.define("LoadSummaries", {
	args: { id: Schema.String },
	messages: [Message.LoadedSummaries, Message.FailedRecords],
	execute: ({ id }) =>
		decoded(Summaries, `${runUrl(id)}/summaries`).pipe(
			Effect.map((summaries) => Message.LoadedSummaries({ id, summaries })),
			Effect.catch((error) => Effect.succeed(Message.FailedRecords({ id, error: error.reason }))),
		),
});

export const LoadPapercuts = Command.define("LoadPapercuts", {
	args: { id: Schema.String },
	messages: [Message.LoadedPapercuts, Message.FailedRecords],
	execute: ({ id }) =>
		decoded(Papercuts, `/api/papercuts?run=${encodeURIComponent(id)}`).pipe(
			Effect.map((papercuts) => Message.LoadedPapercuts({ id, papercuts })),
			Effect.catch((error) => Effect.succeed(Message.FailedRecords({ id, error: error.reason }))),
		),
});

export const LoadGui = Command.define("LoadGui", {
	args: { id: Schema.String },
	messages: [Message.LoadedGui, Message.FailedGui],
	execute: ({ id }) =>
		decoded(GuiTimeline, `${runUrl(id)}/gui`).pipe(
			Effect.map((timeline) => Message.LoadedGui({ id, timeline })),
			Effect.catch((error) => Effect.succeed(Message.FailedGui({ id, error: error.reason }))),
		),
});

// MOUNT

const animationFrames: Frames = { request: (run) => requestAnimationFrame(run), cancel: (frame) => cancelAnimationFrame(frame) };

/** A press on `element`, mouse or finger, each move until it lifts and the place it lifts, as a place across it from 0 to 1; moves come at most once an animation frame, and the place it lifts always comes last. */
const pressAndDrag = <M>(element: HTMLElement, toMessage: (fraction: number) => M) =>
	Stream.callback<M>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const places = dragPlaces(animationFrames, (fraction: number) => Queue.offerUnsafe(queue, toMessage(fraction)));

				const fractionOf = (event: PointerEvent): number => {
					const box = element.getBoundingClientRect();

					return box.width > 0 ? (event.clientX - box.left) / box.width : 0;
				};

				const press = (event: PointerEvent): void => {
					element.setPointerCapture(event.pointerId);
					places.move(fractionOf(event));
				};

				const move = (event: PointerEvent): void => {
					if (element.hasPointerCapture(event.pointerId)) places.move(fractionOf(event));
				};

				const lift = (event: PointerEvent): void => {
					if (element.hasPointerCapture(event.pointerId)) places.release(fractionOf(event));
				};

				element.addEventListener("pointerdown", press);
				element.addEventListener("pointermove", move);
				element.addEventListener("pointerup", lift);

				return { press, move, lift, places };
			}),
			({ press, move, lift, places }) =>
				Effect.sync(() => {
					places.stop();
					element.removeEventListener("pointerdown", press);
					element.removeEventListener("pointermove", move);
					element.removeEventListener("pointerup", lift);
				}),
		).pipe(Effect.andThen(Effect.never)),
	);

/** A wheel over `element`, either way it turns, as a scroll of the window by that share of the element's width; turns come at most once an animation frame. */
const wheelScroll = (element: HTMLElement) =>
	Stream.callback<typeof Message.ScrolledWindow.Type>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				let frame = 0;
				let by = 0;

				const send = (): void => {
					frame = 0;
					Queue.offerUnsafe(queue, Message.ScrolledWindow({ by }));
					by = 0;
				};

				const wheel = (event: WheelEvent): void => {
					const width = element.getBoundingClientRect().width;
					const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;

					event.preventDefault();

					if (width <= 0) return;
					by += (event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? delta : delta * 40) / width;

					if (frame === 0) frame = requestAnimationFrame(send);
				};

				element.addEventListener("wheel", wheel, { passive: false });

				return { wheel, frame: () => frame };
			}),
			({ wheel, frame }) =>
				Effect.sync(() => {
					cancelAnimationFrame(frame());
					element.removeEventListener("wheel", wheel);
				}),
		).pipe(Effect.andThen(Effect.never)),
	);

/** The timeline's window as a scrubber, a press or drag on it moving the playhead there, and the wheel over it scrolling it. */
export const ScrubTimeline = Mount.defineStream("ScrubTimeline", {
	messages: [Message.ScrubbedTo, Message.ScrolledWindow],
	execute: ({ element }) =>
		!(element instanceof HTMLElement)
			? Stream.empty
			: Stream.merge(
					pressAndDrag(element, (fraction) => Message.ScrubbedTo({ fraction })),
					wheelScroll(element),
				),
});

/** The overview strip of the whole run: a press or drag on it moves the playhead there and the window to it. */
export const ScrubOverview = Mount.defineStream("ScrubOverview", {
	messages: [Message.ScrubbedOverview],
	execute: ({ element }) => (!(element instanceof HTMLElement) ? Stream.empty : pressAndDrag(element, (fraction) => Message.ScrubbedOverview({ fraction }))),
});

/** Scrolls the step or paragraph the playhead is in into view; it sits on a marker only that row has, so it runs each time the playhead moves to another row. */
export const KeepInView = Mount.define("KeepInView", {
	messages: [Message.CompletedKeepInView],
	execute: ({ element }) =>
		Effect.sync(() => {
			const row = element.parentElement;
			const pane = row?.closest(".pane");

			if (row && pane) {
				const above = row.getBoundingClientRect().top - pane.getBoundingClientRect().top;
				const below = row.getBoundingClientRect().bottom - pane.getBoundingClientRect().bottom;
				pane.scrollTop += above < 0 ? above : Math.max(0, Math.min(below, above));
			}

			return Message.CompletedKeepInView();
		}),
});

// UPDATE

type Return = Update.Return<Model, Message>;

const watched = (model: Model, change: (watch: Watch) => Return): Return =>
	Shown.match(model.shown, {
		NoRun: () => ({ model }),
		Opening: () => ({ model }),
		Refused: () => ({ model }),
		Open: ({ watch }) => change(watch),
	});

/** The model with `watch` open. An open run is copied rather than made again: making a variant checks it against its schema, the whole run with it, which takes longer than a frame for a long run. */
const withWatch = (model: Model, watch: Watch): Model => modifyFields(model, { shown: (shown) => (Predicate.isTagged(shown, "Open") ? { ...shown, watch } : Shown.Open({ watch })) });

const clamp = (at: number, run: Run, now: number): number => Math.min(Math.max(at, run.startedAt), endOf(run, now));

/** The watch with its window moved to the playhead when the playhead has left it, unless it was scrolled away. */
const inView = (model: Model, watch: Watch): Watch => (watch.scrolledAway ? watch : { ...watch, windowStart: keptInView(watch.run, model.now, watch.windowStart, spanOf(model.zoom), watch.playhead) });

const windowOfWatch = (model: Model, watch: Watch) => windowAt(watch.run, model.now, watch.windowStart, spanOf(model.zoom));

/** Moves the playhead; a look picked with it shows that image of the agent's rather than the client's screen. */
const seek = (model: Model, watch: Watch, at: number, picked: Option.Option<string>): Return => {
	const playhead = clamp(at, watch.run, model.now);

	const frame = Option.isSome(picked)
		? FrameSource.Agent({ picked })
		: FrameSource.match(watch.frame, { Agent: () => FrameSource.Agent({ picked }), Client: () => watch.frame, World: () => watch.frame });

	return { model: withWatch(model, inView(model, { ...watch, playhead, frame, scrolledAway: false, following: isLive(watch.run) && playhead >= endOf(watch.run, model.now) - 1000 })) };
};

const recordsOf = (id: string) => [LoadSummaries({ id }), LoadPapercuts({ id })];

/** Opens the run the URL names, at `t` seconds when it gives one, or shows the run list. Its summaries and papercuts are asked for once it has loaded, so their answers always find it open. */
export const enter = (model: Model, wanted: Readonly<{ run: Option.Option<string>; t: Option.Option<number> }>): Return =>
	Option.match(wanted.run, {
		onNone: () => ({ model: modifyFields(model, { shown: () => Shown.NoRun(), picking: () => false, runs: () => RunList.Loading() }), commands: [LoadRuns()] }),
		onSome: (id) => ({ model: modifyFields(model, { shown: () => Shown.Opening({ id, t: wanted.t }), picking: () => false }), commands: [LoadRun({ id, etag: Option.none() })] }),
	});

const opened = (model: Model, run: Run, etag: Option.Option<string>, t: Option.Option<number>): Model => {
	const playhead = Option.match(t, { onNone: () => (isLive(run) ? endOf(run, model.now) : run.startedAt), onSome: (seconds) => clamp(run.startedAt + seconds * 1000, run, model.now) });

	return withWatch(
		model,
		inView(model, {
			run,
			etag,
			playhead,
			windowStart: centredAt(run, model.now, playhead, spanOf(model.zoom)),
			scrolledAway: false,
			playing: false,
			following: isLive(run) && Option.isNone(t),
			open: [],
			frame: FrameSource.Agent({ picked: Option.none() }),
			gui: GuiPanel.Off(),
			summaries: Option.none(),
			papercuts: [],
		}),
	);
};

const refreshed = (model: Model, watch: Watch, run: Run, etag: Option.Option<string>): Model =>
	withWatch(model, inView(model, { ...watch, run, etag, playhead: watch.following ? endOf(run, model.now) : clamp(watch.playhead, run, model.now) }));

const gotRun = (model: Model, run: Run, etag: Option.Option<string>): Return =>
	Shown.match(model.shown, {
		NoRun: () => ({ model }),
		Opening: ({ id, t }) => (id === run.id ? { model: opened(model, run, etag, t), commands: recordsOf(id) } : { model }),
		Refused: () => ({ model }),
		Open: ({ watch }) => ({ model: watch.run.id === run.id ? refreshed(model, watch, run, etag) : model }),
	});

const togglePlay = (model: Model): Return =>
	watched(model, (watch) => {
		const atEnd = watch.playhead >= endOf(watch.run, model.now);

		return { model: withWatch(model, inView(model, { ...watch, scrolledAway: false, playing: !watch.playing, playhead: !watch.playing && atEnd ? watch.run.startedAt : watch.playhead })) };
	});

/** A tick of the wall clock: playing moves the playhead on at the speed, and a live run's playhead follows its end. */
const ticked = (model: Model, now: number, elapsed: number): Return => {
	const later = modifyFields(model, { now: () => now });

	return Shown.match(later.shown, {
		NoRun: () => ({ model: later }),
		Opening: () => ({ model: later }),
		Refused: () => ({ model: later }),
		Open: ({ watch }) => {
			const end = endOf(watch.run, now);

			if (watch.playing) {
				const playhead = played(timelineOf(watch.run, now), end, watch.playhead, elapsed, model.speed);
				const live = isLive(watch.run);

				const ended = playhead >= end;
				const frame = FrameSource.match(watch.frame, { Agent: () => FrameSource.Agent({ picked: Option.none() }), Client: () => watch.frame, World: () => watch.frame });

				return { model: withWatch(later, inView(later, { ...watch, playhead, frame, playing: ended ? live : true, following: ended ? live : watch.following })) };
			}

			return { model: watch.following ? withWatch(later, inView(later, { ...watch, playhead: end })) : later };
		},
	});
};

/** What a poll fetches again: the run while it is live or has no evaluator row yet, its papercuts while it is live, and its summaries while some are still to come or it is live. */
const polled = (model: Model): Return =>
	watched(model, (watch) => {
		const { id } = watch.run;
		const live = isLive(watch.run);
		const summarizing = Option.exists(watch.summaries, (summaries) => summaries.state === "on" && (summaries.pending > 0 || live));

		const commands = [...(live || watch.run.evaluator === null ? [LoadRun({ id, etag: watch.etag })] : []), ...(live ? [LoadPapercuts({ id })] : []), ...(summarizing ? [LoadSummaries({ id })] : [])];

		return { model, commands };
	});

const nearestSample = (watch: Watch, x: number, z: number): Option.Option<number> => {
	const samples = watch.run.evaluator?.track?.samples ?? [];
	const distance = (sample: { readonly x: number; readonly z: number }): number => Math.hypot(sample.x - x, sample.z - z);

	return Option.fromUndefinedOr(samples.reduce<(typeof samples)[number] | undefined>((best, sample) => (best === undefined || distance(sample) < distance(best) ? sample : best), undefined)).pipe(
		Option.map((sample) => sample.at),
	);
};

/** The GUI's answer for the run open, unless the panel was turned off before it came. */
const gotGui = (model: Model, watch: Watch, id: string, gui: GuiPanel): Model => (watch.run.id === id && Predicate.isTagged(watch.gui, "Loading") ? withWatch(model, { ...watch, gui }) : model);

export const update = (model: Model, message: Message): Return =>
	Message.match<Return>(message, {
		ClickedWho: () =>
			model.picking ? { model: modifyFields(model, { picking: () => false }) } : { model: modifyFields(model, { picking: () => true, runs: () => RunList.Loading() }), commands: [LoadRuns()] },
		LoadedRuns: ({ runs }) => ({ model: modifyFields(model, { runs: () => RunList.Success({ data: runs }) }) }),
		FailedRuns: ({ error }) => ({ model: modifyFields(model, { runs: () => RunList.Failure({ error }) }) }),
		LoadedRun: ({ run, etag }) => gotRun(model, run, etag),
		KeptRun: () => ({ model }),
		FailedRun: ({ id, error }) =>
			Shown.match(model.shown, {
				NoRun: () => ({ model }),
				Opening: (opening) => ({ model: opening.id === id ? modifyFields(model, { shown: () => Shown.Refused({ id, error }) }) : model }),
				Refused: () => ({ model }),
				Open: () => ({ model }),
			}),
		LoadedSummaries: ({ id, summaries }) => watched(model, (watch) => ({ model: watch.run.id === id ? withWatch(model, { ...watch, summaries: Option.some(summaries) }) : model })),
		LoadedPapercuts: ({ id, papercuts }) => watched(model, (watch) => ({ model: watch.run.id === id ? withWatch(model, { ...watch, papercuts }) : model })),
		FailedRecords: () => ({ model }),
		Ticked: ({ now, elapsed }) => ticked(model, now, elapsed),
		Polled: () => polled(model),
		ClickedPlay: () => togglePlay(model),
		PressedSpace: () => togglePlay(model),
		ClickedFollowLive: () => watched(model, (watch) => seek(model, watch, endOf(watch.run, model.now), Option.none())),
		ChoseSpeed: ({ speed }) => ({ model: modifyFields(model, { speed: () => speed }) }),
		ChoseZoom: ({ zoom }) => {
			const zoomed = modifyFields(model, { zoom: () => zoom });

			return watched(zoomed, (watch) => ({ model: withWatch(zoomed, { ...watch, scrolledAway: false, windowStart: centredAt(watch.run, zoomed.now, watch.playhead, spanOf(zoom)) }) }));
		},
		ScrubbedTo: ({ fraction }) => watched(model, (watch) => seek(model, watch, windowOfWatch(model, watch).at(fraction), Option.none())),
		ScrubbedOverview: ({ fraction }) =>
			watched(model, (watch) => {
				const at = timelineOf(watch.run, model.now).at(fraction);

				return seek(model, { ...watch, windowStart: centredAt(watch.run, model.now, at, spanOf(model.zoom)) }, at, Option.none());
			}),
		ScrolledWindow: ({ by }) =>
			watched(model, (watch) => ({ model: withWatch(model, { ...watch, scrolledAway: true, windowStart: scrolled(watch.run, model.now, watch.windowStart, spanOf(model.zoom), by) }) })),
		ClickedTime: ({ at }) => watched(model, (watch) => seek(model, watch, at, Option.none())),
		ClickedLook: ({ at, image }) => watched(model, (watch) => seek(model, watch, at, Option.some(image))),
		ClickedPath: ({ x, z }) => watched(model, (watch) => Option.match(nearestSample(watch, x, z), { onNone: () => ({ model }), onSome: (at) => seek(model, watch, at, Option.none()) })),
		ToggledStep: ({ key, open }) =>
			watched(model, (watch) => ({ model: withWatch(model, { ...watch, open: open ? [...watch.open.filter((shown) => shown !== key), key] : watch.open.filter((shown) => shown !== key) }) })),
		ChoseTab: ({ tab }) => ({ model: modifyFields(model, { tab: () => tab }) }),
		ToggledClientScreen: () =>
			watched(model, (watch) => ({ model: withWatch(model, { ...watch, frame: Predicate.isTagged(watch.frame, "Client") ? FrameSource.Agent({ picked: Option.none() }) : FrameSource.Client() }) })),
		ToggledWorld: () =>
			watched(model, (watch) => ({ model: withWatch(model, { ...watch, frame: Predicate.isTagged(watch.frame, "World") ? FrameSource.Agent({ picked: Option.none() }) : FrameSource.World() }) })),
		ToggledGui: () =>
			watched(model, (watch) =>
				Predicate.isTagged(watch.gui, "Off")
					? { model: withWatch(model, { ...watch, gui: GuiPanel.Loading() }), commands: [LoadGui({ id: watch.run.id })] }
					: { model: withWatch(model, { ...watch, gui: GuiPanel.Off() }) },
			),
		LoadedGui: ({ id, timeline }) => watched(model, (watch) => ({ model: gotGui(model, watch, id, GuiPanel.Shown({ timeline })) })),
		FailedGui: ({ id, error }) => watched(model, (watch) => ({ model: gotGui(model, watch, id, GuiPanel.Refused({ error })) })),
		CompletedKeepInView: () => ({ model }),
	});

export const title = (model: Model): string =>
	Shown.match(model.shown, {
		NoRun: () => "Run viewer",
		Opening: ({ id }) => id,
		Refused: ({ id }) => id,
		Open: ({ watch }) => watch.run.objective ?? watch.run.id,
	});

export const init: Model = { runs: RunList.Idle(), picking: false, speed: 5, zoom: 10, tab: "steps", now: 0, shown: Shown.NoRun() };

// SUBSCRIPTION

const PLAY_TICK_MS = 100;

const LIVE_TICK_MS = 1000;

const POLL = Duration.seconds(2);

const openWatch = (model: Model): Option.Option<Watch> =>
	Shown.match(model.shown, { NoRun: () => Option.none(), Opening: () => Option.none(), Refused: () => Option.none(), Open: ({ watch }) => Option.some(watch) });

/** How often the wall clock ticks: often while playing, once a second while a live run grows, not at all otherwise. */
const tickEvery = (model: Model): Option.Option<number> =>
	openWatch(model).pipe(Option.flatMap((watch) => (watch.playing ? Option.some(PLAY_TICK_MS) : isLive(watch.run) ? Option.some(LIVE_TICK_MS) : Option.none())));

const pollsFor = (model: Model): Option.Option<string> =>
	openWatch(model).pipe(
		Option.filter((watch) => isLive(watch.run) || watch.run.evaluator === null || Option.exists(watch.summaries, (summaries) => summaries.state === "on" && summaries.pending > 0)),
		Option.map((watch) => watch.run.id),
	);

/** The wall clock every `period`, with the time since the previous tick (0 for the first), so a pause between plays is not played. */
const clockTicks = (period: Duration.Duration): Stream.Stream<Message> =>
	Stream.unwrap(
		Effect.gen(function* () {
			let last = yield* Clock.currentTimeMillis;

			return Stream.tick(period).pipe(
				Stream.mapEffect(() =>
					Clock.currentTimeMillis.pipe(
						Effect.map((now) => {
							const elapsed = now - last;
							last = now;

							return Message.Ticked({ now, elapsed });
						}),
					),
				),
			);
		}),
	);

/** Keys on the page itself: space plays or pauses, the left and right arrows scroll the timeline's window by half its length. */
const KEYS = new Map<string, Message>([
	[" ", Message.PressedSpace()],
	["ArrowLeft", Message.ScrolledWindow({ by: -0.5 })],
	["ArrowRight", Message.ScrolledWindow({ by: 0.5 })],
]);

const pageKeys = Stream.callback<Message>((queue) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const listener = (event: KeyboardEvent): void => {
				const message = KEYS.get(event.key);

				if (message === undefined || event.target !== document.body) return;
				event.preventDefault();
				Queue.offerUnsafe(queue, message);
			};

			document.addEventListener("keydown", listener);

			return listener;
		}),
		(listener) => Effect.sync(() => document.removeEventListener("keydown", listener)),
	).pipe(Effect.andThen(Effect.never)),
);

export const subscriptions = Subscription.make<Model, Message>()((entry) => ({
	clock: entry(
		{ every: Schema.Option(Schema.Number) },
		{
			modelToDependencies: (model) => ({ every: tickEvery(model) }),
			dependenciesToStream: ({ every }) =>
				Option.match(every, {
					onNone: () => Stream.empty,
					onSome: (ms) => clockTicks(Duration.millis(ms)),
				}),
		},
	),
	poll: entry(
		{ run: Schema.Option(Schema.String) },
		{
			modelToDependencies: (model) => ({ run: pollsFor(model) }),
			dependenciesToStream: ({ run }) =>
				Option.isSome(run)
					? Stream.tick(POLL).pipe(
							Stream.drop(1),
							Stream.map(() => Message.Polled()),
						)
					: Stream.empty,
		},
	),
	keys: entry(
		{ open: Schema.Boolean },
		{
			modelToDependencies: (model) => ({ open: Option.isSome(openWatch(model)) }),
			dependenciesToStream: ({ open }) => (open ? pageKeys : Stream.empty),
		},
	),
}));
