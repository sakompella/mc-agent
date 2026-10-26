import { Option } from "effect";
import { type Scale, scale } from "../../../view/scale.ts";
import type { Moment, Run } from "../../../wire.ts";

export const isLive = (run: Run): boolean => run.status === "running";

/** When the run ends on the page: `now` while it runs, else its end, or its last moment if it has no end or a moment came after. */
export const endOf = (run: Run, now: number): number => {
	const last = run.moments.at(-1)?.at ?? run.startedAt;

	return isLive(run) ? Math.max(now, last) : Math.max(run.endedAt ?? last, last);
};

/** The bar the timeline draws: every moment but the client frames is activity from its start to its end (to the end of the run while it runs), and so are the milestones and deaths. */
export const timelineOf = (run: Run, now: number): Scale => {
	const end = endOf(run, now);
	const until = (moment: Moment): number => ("end" in moment ? (moment.end ?? (isLive(run) ? end : moment.at)) : moment.at);
	const marks = [...(run.evaluator?.milestones.map((milestone) => milestone.at) ?? []), ...(run.evaluator?.track?.deaths ?? [])];

	return scale(run.startedAt, end, [...run.moments.flatMap((moment) => (moment.kind === "client" ? [] : [[moment.at, until(moment)] as const])), ...marks.map((at) => [at, at] as const)]);
};

/** Where the playhead is `elapsed` ms of wall time later at `speed`: it jumps over idle folds and stops at the end. */
export const played = (bar: Scale, end: number, playhead: number, elapsed: number, speed: number): number => {
	const next = playhead + elapsed * speed;
	const skipped = bar.folds.find((fold) => next > fold.start && next < fold.end)?.end ?? next;

	return Math.min(skipped, end);
};

/** The time of the newest moment at or before the playhead, or the run's start before the first: what the steps, looks and counts up to the playhead depend on. */
export const reachedAt = (run: Run, playhead: number): number => {
	let low = 0;
	let high = run.moments.length;

	while (low < high) {
		const middle = (low + high) >> 1;

		if ((run.moments[middle]?.at ?? Infinity) <= playhead) low = middle + 1;
		else high = middle;
	}

	return Option.fromUndefinedOr(run.moments[low - 1]).pipe(Option.match({ onNone: () => run.startedAt - 1, onSome: (moment) => moment.at }));
};
