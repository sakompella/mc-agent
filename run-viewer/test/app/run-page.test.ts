import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Option } from "effect";
import { Story } from "foldkit/test";
import { endOf, timelineOf } from "../../src/app/page/run/playback.ts";
import { enter, init, LoadPapercuts, LoadRun, LoadSummaries, Message, type Model, Shown, update, type Watch } from "../../src/app/page/run/main.ts";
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
	evaluator: null,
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

test("a poll of a live run asks again for the run since its last answer, its papercuts and its summaries", () => {
	const summarizing = update(opened(live, Option.none(), second(700)), Message.LoadedSummaries({
		id: live.id,
		summaries: { state: "on", model: "luna", spend: { calls: 0, inputTokens: 0, outputTokens: 0 }, capTokens: 1000, pending: 2, error: null, calls: [], stories: [] },
	})).model;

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
	const summaries = { state: "on" as const, model: "luna", spend: { calls: 0, inputTokens: 0, outputTokens: 0 }, capTokens: 1000, pending: 0, error: null, calls: [], stories: [] };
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
