/** Marks something as running in the run: a turn of the main conversation or a bash command. `begin` answers its release, which takes effect once. */
export type Activity = { begin(): () => void };

/**
 * The run's idle time: the time in which nothing it marks is running. It calls `onIdle` once nothing has run for `limitMs` at a stretch;
 * `idleMs` is the idle time so far, all stretches together. `stop` ends the clock.
 */
export type IdleClock = Activity & { idleMs(): number; stop(): void };

export const openIdleClock = (limitMs: number, onIdle: () => void, now: () => number = () => performance.now()): IdleClock => {
	let running = 0;
	let idleSince: number | null = now();
	let earlier = 0;
	let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(onIdle, limitMs);

	return {
		begin: () => {
			if (running++ === 0 && idleSince !== null) {
				earlier += now() - idleSince;
				idleSince = null;
				clearTimeout(timer);
			}

			let released = false;

			return () => {
				if (released) return;
				released = true;

				if (--running > 0 || timer === undefined) return;
				idleSince = now();
				timer = setTimeout(onIdle, limitMs);
			};
		},
		idleMs: () => earlier + (idleSince === null ? 0 : now() - idleSince),
		stop: () => {
			clearTimeout(timer);
			timer = undefined;
		},
	};
};
