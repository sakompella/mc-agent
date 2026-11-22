import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Option, Predicate } from "effect";
import { Story } from "foldkit/test";
import { endOf, timelineOf, windowAt } from "../../src/app/page/run/playback.ts";
import { enter, GuiPanel, init, LoadGui, LoadPapercuts, LoadRun, LoadSummaries, Message, type Model, Shown, spanOf, update, type Watch } from "../../src/app/page/run/main.ts";
import type { Run } from "../../src/wire.ts";

const START = 1_800_000_000_000;

const second = (seconds: number): number => START + seconds * 1000;

/** A finished minute: words, a tool call, ten idle minutes, then the agent's last words. */
const replay: Run = {
	id: "replay",
	startedAt: START,
	endedAt: second(700),
	status: "finished",
	objective: "Ring the bell.",
	model: null,
	set: "lamo_b",
	frameSize: null,
	segment: null,
	nextSegment: null,
	evaluator: null,
	latency: {},
	resources: [],
	moments: [
		{ kind: "words", at: second(1), text: "Looking around.", thinking: "" },
		{ kind: "tool", id: "call-1", at: second(5), end: second(6), name: "bash", args: { command: "ls" }, ok: true, result: "" },
		{ kind: "event", at: second(690), text: "I did not find the bell." },
	],
};

const live: Run = { ...replay, id: "live", status: "running", endedAt: null };

const opening = (run: Run, t: Option.Option<number>): Model => ({ ...init, shown: Shown.Opening({ id: run.id, t }) });

const watchOf = (model: Model): Watch =>
	Shown.match(model.shown, {
		NoRun: () => expect.unreachable("no run is open"),
		Opening: () => expect.unreachable("the run is still opening"),
		Refused: () => expect.unreachable("the run was refused"),
		Open: ({ watch }) => watch,
	});

const opened = (run: Run, t: Option.Option<number>, now = second(0)): Model => {
	const { model } = update({ ...opening(run, t), now }, Message.LoadedRun({ run, etag: Option.some("v1") }));

	return model;
};

test("a run opens at the time its link gives, or at its start", () => {
	Story.story(
		update,
		Story.given(opening(replay, Option.some(5))),
		Story.message(Message.LoadedRun({ run: replay, etag: Option.none() })),
		Story.model((model) => expect(watchOf(model).playhead).toBe(second(5))),
		Story.Command.resolveAll([LoadSummaries, Message.FailedRecords({ id: replay.id, error: "offline" })], [LoadPapercuts, Message.FailedRecords({ id: replay.id, error: "offline" })]),
	);

	expect(watchOf(opened(replay, Option.none())).playhead).toBe(START);
});

test("a live run opened without a time follows its end as the clock ticks", () => {
	Story.story(
		update,
		Story.given(opened(live, Option.none(), second(700))),
		Story.message(Message.Ticked({ now: second(710), elapsed: 1000 })),
		Story.model((model) => {
			expect(watchOf(model).following).toBe(true);
			expect(watchOf(model).playhead).toBe(second(710));
		}),
	);
});

test("playing moves the playhead forward at the speed, jumps idle folds, and stops at the end of a replay", () => {
	hegel.test((tc) => {
		const ticks = tc.draw(gs.arrays(gs.integers({ minValue: 0, maxValue: 5000 }), { minSize: 1, maxSize: 40 }));
		const playing = update(opened(replay, Option.none()), Message.ClickedPlay()).model;

		const final = ticks.reduce((model, elapsed) => {
			const before = watchOf(model);
			const after = update(model, Message.Ticked({ now: model.now + elapsed, elapsed })).model;
			const watch = watchOf(after);

			expect(watch.playhead).toBeGreaterThanOrEqual(before.playhead);
			expect(watch.playhead).toBeLessThanOrEqual(endOf(replay, after.now));

			if (before.playing) expect(watch.playhead).toBeGreaterThanOrEqual(Math.min(before.playhead + elapsed * model.speed, endOf(replay, after.now)));

			for (const fold of timelineOf(replay, after.now).folds) expect(watch.playhead > fold.start && watch.playhead < fold.end).toBe(false);

			return after;
		}, playing);

		const watch = watchOf(final);

		expect(watch.playing).toBe(watch.playhead < endOf(replay, final.now));
	});
});

test("scrubbing anywhere on the timeline, even past its ends, puts the playhead inside the run, and further right is never earlier", () => {
	hegel.test((tc) => {
		const [left, right] = tc.draw(gs.arrays(gs.floats({ minValue: -0.5, maxValue: 1.5, allowNan: false }), { minSize: 2, maxSize: 2 })).toSorted((a, b) => a - b);
		const model = opened(replay, Option.none());
		const at = (fraction: number): number => watchOf(update(model, Message.ScrubbedTo({ fraction })).model).playhead;

		expect(at(left ?? 0)).toBeGreaterThanOrEqual(START);
		expect(at(right ?? 0)).toBeLessThanOrEqual(endOf(replay, model.now));
		expect(at(right ?? 0)).toBeGreaterThanOrEqual(at(left ?? 0));
	});
});

/** Three hours with a bash command every half minute, so nothing folds and the timeline shows ten minutes of it at a time. */
const long: Run = {
	...replay,
	id: "long",
	endedAt: second(3 * 3600),
	moments: Array.from({ length: 360 }, (_, index) => ({
		kind: "tool" as const,
		id: `call-${index}`,
		at: second(index * 30),
		end: second(index * 30 + 5),
		name: "bash",
		args: { command: "ls" },
		ok: true,
		result: "",
	})),
};

const shownOf = (model: Model) => {
	const watch = watchOf(model);

	return windowAt(watch.run, model.now, watch.windowStart, spanOf(model.zoom));
};

const message = (tc: hegel.TestCase, now: number): Message =>
	tc.draw(
		gs.oneOf<Message>(
			gs.integers({ minValue: -600, maxValue: 3 * 3600 + 600 }).map((seconds) => Message.ClickedTime({ at: second(seconds) })),
			gs.floats({ minValue: -0.5, maxValue: 1.5, allowNan: false }).map((fraction) => Message.ScrubbedTo({ fraction })),
			gs.floats({ minValue: -0.5, maxValue: 1.5, allowNan: false }).map((fraction) => Message.ScrubbedOverview({ fraction })),
			gs.floats({ minValue: -3, maxValue: 3, allowNan: false }).map((by) => Message.ScrolledWindow({ by })),
			gs.sampledFrom([2, 10, 30, 60, 120, "all"] as const).map((zoom) => Message.ChoseZoom({ zoom })),
			gs.just(Message.ClickedPlay()),
			gs.integers({ minValue: 0, maxValue: 60_000 }).map((elapsed) => Message.Ticked({ now: now + elapsed, elapsed })),
		),
	);

test("the window stays inside the run and as long as the zoom, and holds the playhead unless it was scrolled away", () => {
	hegel.test((tc) => {
		const count = tc.draw(gs.integers({ minValue: 1, maxValue: 30 }));

		Array.from({ length: count }).reduce<Model>(
			(model) => {
				const next = message(tc, model.now);
				const after = update(model, next).model;
				const shown = shownOf(after);
				const bar = timelineOf(long, after.now);
				const { playhead } = watchOf(after);

				expect(shown.start).toBeGreaterThanOrEqual(long.startedAt);
				expect(shown.end).toBeLessThanOrEqual(endOf(long, after.now));
				expect((bar.pos(shown.end) - bar.pos(shown.start)) * bar.length).toBeCloseTo(Math.min(spanOf(after.zoom), bar.length), 0);

				if (Predicate.isTagged(next, "ScrolledWindow")) {
					expect(playhead).toBe(watchOf(model).playhead);
					expect(watchOf(after).scrolledAway).toBe(true);
				} else if (!watchOf(after).scrolledAway) {
					expect(playhead).toBeGreaterThanOrEqual(shown.start - 1);
					expect(playhead).toBeLessThanOrEqual(shown.end + 1);
				}

				return after;
			},
			opened(long, Option.some(3600)),
		);
	});
});

test("scrubbing inside the window does not move it, and the overview moves the playhead to its place on the whole run", () => {
	hegel.test((tc) => {
		const model = opened(long, Option.some(tc.draw(gs.integers({ minValue: 0, maxValue: 3 * 3600 }))));
		const fraction = tc.draw(gs.floats({ minValue: 0, maxValue: 1, allowNan: false }));
		const scrubbed = update(model, Message.ScrubbedTo({ fraction })).model;

		expect(watchOf(scrubbed).windowStart).toBe(watchOf(model).windowStart);
		expect(watchOf(scrubbed).playhead).toBeCloseTo(shownOf(model).at(fraction), 0);
		expect(watchOf(update(model, Message.ScrubbedOverview({ fraction })).model).playhead).toBeCloseTo(timelineOf(long, model.now).at(fraction), 0);
	});
});

test("a window scrolled away from a live run stays where it was through ticks and new records until follow live", () => {
	const growing: Run = { ...long, id: "growing", status: "running", endedAt: null };
	const now = second(3 * 3600);
	const scrolledBack = update(opened(growing, Option.none(), now), Message.ScrolledWindow({ by: -1 })).model;
	const held = watchOf(scrolledBack).windowStart;

	Story.story(
		update,
		Story.given(scrolledBack),
		Story.message(Message.Ticked({ now: now + 1000, elapsed: 1000 })),
		Story.message(Message.LoadedRun({ run: growing, etag: Option.some("v2") })),
		Story.model((model) => {
			expect(watchOf(model).windowStart).toBe(held);
			expect(watchOf(model).following).toBe(true);
			expect(watchOf(model).playhead).toBe(now + 1000);
			expect(watchOf(model).playhead).toBeGreaterThan(shownOf(model).end);
		}),
		Story.message(Message.ClickedFollowLive()),
		Story.model((model) => {
			expect(watchOf(model).following).toBe(true);
			expect(watchOf(model).playhead).toBeLessThanOrEqual(shownOf(model).end);
			expect(watchOf(model).playhead).toBeGreaterThanOrEqual(shownOf(model).start);
		}),
	);
});

test("a window scrolled away from a paused playhead stays there when the run's records come again", () => {
	const growing: Run = { ...long, id: "growing", status: "running", endedAt: null };
	const now = second(3 * 3600);
	const paused = update(opened(growing, Option.some(3600), now), Message.ScrolledWindow({ by: 2 })).model;

	Story.story(
		update,
		Story.given(paused),
		Story.message(Message.LoadedRun({ run: growing, etag: Option.some("v2") })),
		Story.message(Message.Ticked({ now: now + 1000, elapsed: 1000 })),
		Story.model((model) => {
			expect(watchOf(model).windowStart).toBe(watchOf(paused).windowStart);
			expect(watchOf(model).playhead).toBe(second(3600));
			expect(watchOf(model).playhead).toBeLessThan(shownOf(model).start);
		}),
	);
});

test("a poll of a live run asks again for the run since its last answer, its papercuts and its summaries", () => {
	const summarizing = update(
		opened(live, Option.none(), second(700)),
		Message.LoadedSummaries({
			id: live.id,
			summaries: {
				state: "on",
				model: "luna",
				spend: { calls: 0, inputTokens: 0, outputTokens: 0 },
				capTokens: 1000,
				pending: 2,
				error: null,
				calls: [],
				stories: [],
				storyProgress: { answered: 0, total: 0 },
			},
		}),
	).model;

	Story.story(
		update,
		Story.given(summarizing),
		Story.message(Message.Polled()),
		Story.Command.expectExact(LoadRun({ id: live.id, etag: Option.some("v1") }), LoadPapercuts({ id: live.id }), LoadSummaries({ id: live.id })),
		Story.Command.resolveAll(
			[LoadRun, Message.KeptRun({ id: live.id })],
			[LoadPapercuts, Message.LoadedPapercuts({ id: live.id, papercuts: [] })],
			[LoadSummaries, Message.FailedRecords({ id: live.id, error: "offline" })],
		),
	);
});

test("a run's summaries and papercuts are asked for once it has loaded, so a slow run answer does not lose them", () => {
	const summaries = {
		state: "on" as const,
		model: "luna",
		spend: { calls: 0, inputTokens: 0, outputTokens: 0 },
		capTokens: 1000,
		pending: 0,
		error: null,
		calls: [],
		stories: [],
		storyProgress: { answered: 0, total: 0 },
	};

	const papercut = { id: "abc", run: replay.id, at: second(5), offsetS: 5, summary: "", expected: "", happened: "", reproduce: null, decision: null };
	const entered = enter(init, { run: Option.some(replay.id), t: Option.none() });

	expect(entered.commands?.map((command) => command.name)).toEqual([LoadRun.name]);

	Story.story(
		update,
		Story.given(entered.model),
		Story.message(Message.LoadedRun({ run: replay, etag: Option.none() })),
		Story.Command.expectExact(LoadSummaries({ id: replay.id }), LoadPapercuts({ id: replay.id })),
		Story.Command.resolveAll([LoadSummaries, Message.LoadedSummaries({ id: replay.id, summaries })], [LoadPapercuts, Message.LoadedPapercuts({ id: replay.id, papercuts: [papercut] })]),
		Story.model((model) => {
			expect(Option.isSome(watchOf(model).summaries)).toBe(true);
			expect(watchOf(model).papercuts.length).toBe(1);
		}),
	);
});

test("the 3D world stays in the frame while the playhead moves, and a look picked from the steps shows that look instead", () => {
	const world = update(opened(replay, Option.none()), Message.ToggledWorld()).model;
	const scrubbed = update(world, Message.ClickedTime({ at: second(5) })).model;

	expect(watchOf(scrubbed).frame._tag).toBe("World");
	expect(watchOf(update(scrubbed, Message.ClickedLook({ at: second(5), image: "abc" })).model).frame._tag).toBe("Agent");
	expect(watchOf(update(scrubbed, Message.ToggledWorld()).model).frame._tag).toBe("Agent");
	expect(watchOf(update(scrubbed, Message.ToggledClientScreen()).model).frame._tag).toBe("Client");
});

test("the GUI panel asks for the run's replay when turned on, and an answer that comes after it was turned off is dropped", () => {
	const timeline = { start: START, clicks: false, unread: 0, events: [{ kind: "set_carried_item" as const, at: second(1), slot: 2 }] };

	Story.story(
		update,
		Story.given(opened(replay, Option.none())),
		Story.message(Message.ToggledGui()),
		Story.Command.expectExact(LoadGui({ id: replay.id })),
		Story.Command.resolve(LoadGui, Message.LoadedGui({ id: replay.id, timeline })),
		Story.model((model) => expect(watchOf(model).gui).toEqual(GuiPanel.Shown({ timeline }))),
	);

	const asked = update(opened(replay, Option.none()), Message.ToggledGui()).model;
	const off = update(asked, Message.ToggledGui()).model;

	expect(watchOf(update(off, Message.LoadedGui({ id: replay.id, timeline })).model).gui).toEqual(GuiPanel.Off());
});
