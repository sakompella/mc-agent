import { Option } from "effect";
import { centredOn, type Scale, scale, windowOf } from "../../../view/scale.ts";
import type { Moment, Run } from "../../../wire.ts";

export const isLive = (run: Run): boolean => run.status === "running";

/** When the run ends on the page: `now` while it runs, else its end, or its last moment if it has no end or a moment came after. */
export const endOf = (run: Run, now: number): number => {
	const last = run.moments.at(-1)?.at ?? run.startedAt;

	return isLive(run) ? Math.max(now, last) : Math.max(run.endedAt ?? last, last);
};

const bars = new WeakMap<Run, { readonly end: number; readonly bar: Scale }>();

/** The bar the timeline draws: every moment but the client frames is activity from its start to its end (to the end of the run while it runs), and so are the milestones and deaths. */
export const timelineOf = (run: Run, now: number): Scale => {
	const end = endOf(run, now);
	const known = bars.get(run);

	if (known !== undefined && known.end === end) return known.bar;
	const until = (moment: Moment): number => ("end" in moment ? (moment.end ?? (isLive(run) ? end : moment.at)) : moment.at);
	const marks = [...(run.evaluator?.milestones.map((milestone) => milestone.at) ?? []), ...(run.evaluator?.track?.deaths ?? [])];
	const bar = scale(run.startedAt, end, [...run.moments.flatMap((moment) => (moment.kind === "client" ? [] : [[moment.at, until(moment)] as const])), ...marks.map((at) => [at, at] as const)]);

	bars.set(run, { end, bar });

	return bar;
};

/** The part of the bar the timeline shows: `span` of shown time from `from`, or the whole bar. */
export const windowAt = (run: Run, now: number, from: number, span: number): Scale => windowOf(timelineOf(run, now), from, span);

/** Where a window `span` long starts with `at` in its middle, or as near the middle as the ends of the bar allow. */
export const centredAt = (run: Run, now: number, at: number, span: number): number => windowAt(run, now, centredOn(timelineOf(run, now), at, span), span).start;

/** Where the window starts once the playhead is at `playhead`: where it was while that is in view, else with the playhead in its middle. */
export const keptInView = (run: Run, now: number, from: number, span: number, playhead: number): number => {
	const shown = windowAt(run, now, from, span);

	return playhead >= shown.start && playhead <= shown.end ? shown.start : centredAt(run, now, playhead, span);
};

/** Where the window starts once it is moved by `by` of its own length (negative is earlier), kept inside the bar. */
export const scrolled = (run: Run, now: number, from: number, span: number, by: number): number => {
	const bar = timelineOf(run, now);
	const shown = windowAt(run, now, from, span);

	return windowAt(run, now, bar.at(bar.pos(shown.start) + (by * shown.length) / bar.length), span).start;
};

/** Where the playhead is `elapsed` ms of wall time later at `speed`: it jumps over idle folds and stops at the end. */
export const played = (bar: Scale, end: number, playhead: number, elapsed: number, speed: number): number => {
	const next = playhead + elapsed * speed;
	const skipped = bar.folds.find((fold) => next > fold.start && next < fold.end)?.end ?? next;

	return Math.min(skipped, end);
};

/** How many moments from the first have a time `early` holds for; `early` must hold for a prefix of the moments, as "before" does in time order. */
export const countWhile = (run: Run, early: (at: number) => boolean): number => {
	let low = 0;
	let high = run.moments.length;

	while (low < high) {
		const middle = (low + high) >> 1;

		if (early(run.moments[middle]?.at ?? Infinity)) low = middle + 1;
		else high = middle;
	}

	return low;
};

/** The time of the newest moment at or before the playhead, or the run's start before the first: what the steps, looks and counts up to the playhead depend on. */
export const reachedAt = (run: Run, playhead: number): number =>
	Option.fromUndefinedOr(run.moments[countWhile(run, (at) => at <= playhead) - 1]).pipe(Option.match({ onNone: () => run.startedAt - 1, onSome: (moment) => moment.at }));
