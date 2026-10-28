import type { Activity } from "./idle.ts";

/** How many nudges come in a row with no tool call between them. */
export const NUDGES_IN_A_ROW = 3;

/**
 * The stops of a run: the times its main conversation's turn has ended and nothing of the agent's runs, no bash command and no program connected to the broker.
 * Turns and bash commands are marked with `begin`, each mark passed on to `activity`; `executions` says how many programs are connected, and `paused` whether the run
 * is paused for a rate limit, which is no stop either. Each time the run comes to a stop after its first turn, `nudge` is asked to send nudge number `n` and answers
 * whether it did; at most `NUDGES_IN_A_ROW` are sent with no `toolCalled` between them. `stoppedMs` is the time stopped so far, in all. After `stop` no nudge is asked for and no more time is counted.
 */
export type Stops = Activity & { executions(live: number): void; paused(paused: boolean): void; toolCalled(): void; sent(): number; stoppedMs(): number; stop(): void };

export const openStops = (nudge: (n: number) => boolean, activity?: Activity, now: () => number = () => performance.now()): Stops => {
	let running = 0;
	let executions = 0;
	let paused = false;
	let started = false;
	let ended = false;
	let stoppedSince: number | null = null;
	let earlier = 0;
	let inARow = 0;
	let sent = 0;

	const settle = (): void => {
		const stopped = started && !ended && running === 0 && executions === 0 && !paused;

		if (stoppedSince !== null && !stopped) {
			earlier += now() - stoppedSince;
			stoppedSince = null;
		} else if (stoppedSince === null && stopped) {
			stoppedSince = now();

			if (inARow < NUDGES_IN_A_ROW && nudge(sent + 1)) {
				sent += 1;
				inARow += 1;
			}
		}
	};

	return {
		begin: () => {
			running += 1;
			started = true;
			settle();
			const release = activity?.begin();
			let released = false;

			return () => {
				if (released) return;
				released = true;
				release?.();
				running -= 1;
				settle();
			};
		},
		executions: (live) => {
			executions = live;
			settle();
		},
		paused: (on) => {
			paused = on;
			settle();
		},
		toolCalled: () => {
			inARow = 0;
		},
		sent: () => sent,
		stoppedMs: () => earlier + (stoppedSince === null ? 0 : now() - stoppedSince),
		stop: () => {
			ended = true;
			settle();
		},
	};
};
