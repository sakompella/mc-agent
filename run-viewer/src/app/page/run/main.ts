import { Clock, Duration, Effect, Option, Predicate, Queue, Schema, Stream } from "effect";
import { AsyncData, Command, Mount, Subscription, Update } from "foldkit";
import { defineMessageUnion } from "foldkit/message";
import { defineTaggedUnion } from "foldkit/schema";
import { modifyFields } from "foldkit/struct";
import { Papercuts, Run, RunSummaries, Summaries } from "../../../wire.ts";
import { endOf, isLive, played, timelineOf } from "./playback.ts";

// MODEL

export const Tab = Schema.Literals(["steps", "story", "looks", "papercuts"]);

export type Tab = typeof Tab.Type;

export const SPEEDS = [1, 2, 5, 10, 30] as const;

export const Speed = Schema.Literals(SPEEDS);

export type Speed = typeof Speed.Type;

/** What the frame shows: the agent's frames, with the look picked from a step or the looks grid when several share a time, or the client's own screen as the evaluator recorded it. */
export const FrameSource = defineTaggedUnion({ Agent: { picked: Schema.Option(Schema.String) }, Client: {} });

export type FrameSource = typeof FrameSource.Type;

/** An open run and how it is being watched. The playhead and `now` are milliseconds since the epoch; `open` holds the keys of the unfolded steps. */
export const Watch = Schema.Struct({
	run: Run,
	etag: Schema.Option(Schema.String),
	playhead: Schema.Number,
	playing: Schema.Boolean,
	following: Schema.Boolean,
	open: Schema.Array(Schema.String),
	frame: FrameSource,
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

export const Model = Schema.Struct({ runs: RunList.schema, picking: Schema.Boolean, speed: Speed, tab: Tab, now: Schema.Number, shown: Shown });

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
	PressedSpace: {},
	ChoseSpeed: { speed: Speed },
	ScrubbedTo: { fraction: Schema.Number },
	ClickedTime: { at: Schema.Number },
	ClickedLook: { at: Schema.Number, image: Schema.String },
	ClickedPath: { x: Schema.Number, z: Schema.Number },
	ToggledStep: { key: Schema.String, open: Schema.Boolean },
	ChoseTab: { tab: Tab },
	ToggledClientScreen: {},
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

const refused = (response: Response) =>
	Effect.promise(() => response.text()).pipe(Effect.flatMap((reason) => Effect.fail(new RequestFailed({ reason: `${response.status}: ${reason}` }))));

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

// MOUNT

/** The timeline as a touch scrubber: a press on it, mouse or finger, and each move until it lifts, is a place on the bar from 0 to 1. */
export const ScrubTimeline = Mount.defineStream("ScrubTimeline", {
	messages: [Message.ScrubbedTo],
	execute: ({ element }) =>
		!(element instanceof HTMLElement)
			? Stream.empty
			: Stream.callback<typeof Message.ScrubbedTo.Type>((queue) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					const place = (event: PointerEvent): void => {
						const box = element.getBoundingClientRect();

						Queue.offerUnsafe(queue, Message.ScrubbedTo({ fraction: box.width > 0 ? (event.clientX - box.left) / box.width : 0 }));
					};

					const press = (event: PointerEvent): void => {
						element.setPointerCapture(event.pointerId);
						place(event);
					};

					const move = (event: PointerEvent): void => {
						if (element.hasPointerCapture(event.pointerId)) place(event);
					};

					element.addEventListener("pointerdown", press);
					element.addEventListener("pointermove", move);

					return { press, move };
				}),
				({ press, move }) =>
					Effect.sync(() => {
						element.removeEventListener("pointerdown", press);
						element.removeEventListener("pointermove", move);
					}),
			).pipe(Effect.andThen(Effect.never)),
		),
});

/** Scrolls the step or paragraph the playhead is in into view; it sits on a marker only that row has, so it runs each time the playhead moves to another row. */
export const KeepInView = Mount.define("KeepInView", {
	messages: [Message.CompletedKeepInView],
	execute: ({ element }) =>
		Effect.sync(() => {
			element.parentElement?.scrollIntoView({ block: "nearest" });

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

/** Moves the playhead; a look picked with it shows that image of the agent's rather than the client's screen. */
const seek = (model: Model, watch: Watch, at: number, picked: Option.Option<string>): Return => {
	const playhead = clamp(at, watch.run, model.now);
	const frame = Option.isSome(picked) ? FrameSource.Agent({ picked }) : FrameSource.match(watch.frame, { Agent: () => FrameSource.Agent({ picked }), Client: () => watch.frame });

	return { model: withWatch(model, { ...watch, playhead, frame, following: isLive(watch.run) && playhead >= endOf(watch.run, model.now) - 1000 }) };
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

	return withWatch(model, { run, etag, playhead, playing: false, following: isLive(run) && Option.isNone(t), open: [], frame: FrameSource.Agent({ picked: Option.none() }), summaries: Option.none(), papercuts: [] });
};

const refreshed = (model: Model, watch: Watch, run: Run, etag: Option.Option<string>): Model =>
	withWatch(model, { ...watch, run, etag, playhead: watch.following ? endOf(run, model.now) : clamp(watch.playhead, run, model.now) });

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

		return { model: withWatch(model, { ...watch, playing: !watch.playing, playhead: !watch.playing && atEnd ? watch.run.startedAt : watch.playhead }) };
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
				const frame = FrameSource.match(watch.frame, { Agent: () => FrameSource.Agent({ picked: Option.none() }), Client: () => watch.frame });

				return { model: withWatch(later, { ...watch, playhead, frame, playing: ended ? live : true, following: ended ? live : watch.following }) };
			}

			return { model: watch.following ? withWatch(later, { ...watch, playhead: end }) : later };
		},
	});
};

/** What a poll fetches again: the run while it is live or has no evaluator row yet, its papercuts while it is live, and its summaries while some are still to come or it is live. */
const polled = (model: Model): Return =>
	watched(model, (watch) => {
		const { id } = watch.run;
		const live = isLive(watch.run);
		const summarizing = Option.exists(watch.summaries, (summaries) => summaries.state === "on" && (summaries.pending > 0 || live));

		const commands = [
			...(live || watch.run.evaluator === null ? [LoadRun({ id, etag: watch.etag })] : []),
			...(live ? [LoadPapercuts({ id })] : []),
			...(summarizing ? [LoadSummaries({ id })] : []),
		];

		return { model, commands };
	});

const nearestSample = (watch: Watch, x: number, z: number): Option.Option<number> => {
	const samples = watch.run.evaluator?.track?.samples ?? [];
	const distance = (sample: { readonly x: number; readonly z: number }): number => Math.hypot(sample.x - x, sample.z - z);

	return Option.fromUndefinedOr(samples.reduce<(typeof samples)[number] | undefined>((best, sample) => (best === undefined || distance(sample) < distance(best) ? sample : best), undefined)).pipe(Option.map((sample) => sample.at));
};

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
		ChoseSpeed: ({ speed }) => ({ model: modifyFields(model, { speed: () => speed }) }),
		ScrubbedTo: ({ fraction }) => watched(model, (watch) => seek(model, watch, timelineOf(watch.run, model.now).at(fraction), Option.none())),
		ClickedTime: ({ at }) => watched(model, (watch) => seek(model, watch, at, Option.none())),
		ClickedLook: ({ at, image }) => watched(model, (watch) => seek(model, watch, at, Option.some(image))),
		ClickedPath: ({ x, z }) => watched(model, (watch) => Option.match(nearestSample(watch, x, z), { onNone: () => ({ model }), onSome: (at) => seek(model, watch, at, Option.none()) })),
		ToggledStep: ({ key, open }) =>
			watched(model, (watch) => ({ model: withWatch(model, { ...watch, open: open ? [...watch.open.filter((shown) => shown !== key), key] : watch.open.filter((shown) => shown !== key) }) })),
		ChoseTab: ({ tab }) => ({ model: modifyFields(model, { tab: () => tab }) }),
		ToggledClientScreen: () =>
			watched(model, (watch) => ({ model: withWatch(model, { ...watch, frame: FrameSource.match(watch.frame, { Agent: () => FrameSource.Client(), Client: () => FrameSource.Agent({ picked: Option.none() }) }) }) })),
		CompletedKeepInView: () => ({ model }),
	});

export const title = (model: Model): string =>
	Shown.match(model.shown, {
		NoRun: () => "Run viewer",
		Opening: ({ id }) => id,
		Refused: ({ id }) => id,
		Open: ({ watch }) => watch.run.objective ?? watch.run.id,
	});

export const init: Model = { runs: RunList.Idle(), picking: false, speed: 5, tab: "steps", now: 0, shown: Shown.NoRun() };

// SUBSCRIPTION

const PLAY_TICK_MS = 100;

const LIVE_TICK_MS = 1000;

const POLL = Duration.seconds(2);

const openWatch = (model: Model): Option.Option<Watch> => Shown.match(model.shown, { NoRun: () => Option.none(), Opening: () => Option.none(), Refused: () => Option.none(), Open: ({ watch }) => Option.some(watch) });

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

const spaceKey = Stream.callback<Message>((queue) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const listener = (event: KeyboardEvent): void => {
				if (event.key !== " " || event.target !== document.body) return;
				event.preventDefault();
				Queue.offerUnsafe(queue, Message.PressedSpace());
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
			dependenciesToStream: ({ run }) => (Option.isSome(run) ? Stream.tick(POLL).pipe(Stream.drop(1), Stream.map(() => Message.Polled())) : Stream.empty),
		},
	),
	space: entry(
		{ open: Schema.Boolean },
		{
			modelToDependencies: (model) => ({ open: Option.isSome(openWatch(model)) }),
			dependenciesToStream: ({ open }) => (open ? spaceKey : Stream.empty),
		},
	),
}));
