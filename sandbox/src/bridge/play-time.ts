import type { Clock } from "./clock.ts";

type Span = { from: number; to: number };

/**
 * A run's time limit, counted in time played: `end` is called once `ms` of it have passed. The count starts at `start` and stands still
 * from `pause` to `resume`, which may come in any order and more than once. `playedMs` is how much of it had been played `agoMs` ago, by default now.
 */
export function playTime(ms: number, clock: Clock, end: () => void) {
	const played: Span[] = [];
	let playingSince: number | null = null;
	let started = false;
	let paused = false;
	let generation = 0;

	const playedMs = (agoMs = 0): number => {
		const at = clock.now() - agoMs;
		const spans = playingSince === null ? played : [...played, { from: playingSince, to: clock.now() }];

		return spans.reduce((sum, { from, to }) => sum + Math.max(0, Math.min(to, at) - from), 0);
	};

	const play = (): void => {
		const leftMs = ms - playedMs();
		playingSince = clock.now();
		const current = ++generation;
		void clock.sleep(leftMs).then(() => {
			if (current === generation) end();
		});
	};

	return {
		playedMs,
		start: () => {
			started = true;

			if (!paused && playingSince === null) play();
		},
		pause: () => {
			paused = true;

			if (playingSince === null) return;
			played.push({ from: playingSince, to: clock.now() });
			playingSince = null;
			generation += 1;
		},
		resume: () => {
			paused = false;

			if (started && playingSince === null) play();
		},
	};
}
