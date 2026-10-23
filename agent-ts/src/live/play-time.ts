import type { Clock } from "../clock.ts";

/**
 * A run's time limit, counted in time played: `end` is called once `ms` of it have passed. The count starts at `start` and stands still
 * from `pause` to `resume`, which may come in any order and more than once.
 */
export function playTime(ms: number, clock: Clock, end: () => void): { start: () => void; pause: () => void; resume: () => void } {
	let leftMs = ms;
	let playingSince: number | null = null;
	let started = false;
	let paused = false;
	let generation = 0;

	const play = (): void => {
		playingSince = clock.now();
		const current = ++generation;
		void clock.sleep(leftMs).then(() => {
			if (current === generation) end();
		});
	};

	return {
		start: () => {
			started = true;

			if (!paused && playingSince === null) play();
		},
		pause: () => {
			paused = true;

			if (playingSince === null) return;
			leftMs -= clock.now() - playingSince;
			playingSince = null;
			generation += 1;
		},
		resume: () => {
			paused = false;

			if (started && playingSince === null) play();
		},
	};
}
