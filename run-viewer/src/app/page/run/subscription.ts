import { Clock, Duration, Effect, Option, Queue, Schema, Stream } from "effect";
import { Subscription } from "foldkit";
import { Message, type Model, Shown, type Watch } from "./main.ts";
import { isLive } from "./playback.ts";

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
