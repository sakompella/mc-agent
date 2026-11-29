import type { Clock } from "./bridge/clock.ts";
import { playTime } from "./bridge/play-time.ts";

/**
 * The run's pause, for a rate limit (ADR-0042) or a control outage (ADR-0053), as the main conversation and the bash commands follow it. `resumed` resolves once the run is not paused,
 * at once when it is not, or when `signal` aborts. `listen` hears each start and end of a pause and answers its own end. `deadline` calls `end`
 * once `ms` have passed on the run's clock outside pauses, and answers its cancel.
 */
export type RunPause = {
	paused(): boolean;
	resumed(signal?: AbortSignal): Promise<void>;
	listen(hear: (paused: boolean) => void): () => void;
	deadline(ms: number, end: () => void): () => void;
};

/** The runtime's side of the pause: `pause` when it has held input back, `resume` once control is back. Each takes effect once in a row. */
export type RunPauseSwitch = RunPause & { pause(): void; resume(): void };

export const openRunPause = (clock: Clock): RunPauseSwitch => {
	let current: PromiseWithResolvers<void> | null = null;
	const listeners = new Set<(paused: boolean) => void>();

	const listen = (hear: (paused: boolean) => void) => {
		listeners.add(hear);

		return () => void listeners.delete(hear);
	};

	const turn = (paused: boolean): void => {
		if (paused === (current !== null)) return;
		const ended = current;

		current = paused ? Promise.withResolvers() : null;

		for (const hear of listeners) hear(paused);
		ended?.resolve();
	};

	return {
		pause: () => turn(true),
		resume: () => turn(false),
		paused: () => current !== null,
		resumed: async (signal) => {
			if (current === null) return;
			const aborted = Promise.withResolvers<void>();
			const abort = () => aborted.resolve();

			signal?.addEventListener("abort", abort, { once: true });

			if (signal?.aborted === true) abort();

			try {
				await Promise.race([current.promise, aborted.promise]);
			} finally {
				signal?.removeEventListener("abort", abort);
			}
		},
		listen,
		deadline: (ms, end) => {
			const limit = playTime(ms, clock, end);
			const unlisten = listen((paused) => (paused ? limit.pause() : limit.resume()));

			if (current !== null) limit.pause();
			limit.start();

			return () => {
				unlisten();
				limit.pause();
			};
		},
	};
};
