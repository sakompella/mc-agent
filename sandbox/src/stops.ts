import type { Activity } from "./idle.ts";

/**
 * The stops of a run: the times its main conversation's turn has ended and nothing of the agent's runs, no bash command, no program connected to the broker and no one-shot heartbeat pending.
 * Turns and bash commands are marked with `begin`, each mark passed on to `activity`; `executions` says how many programs are connected, `heartbeats` how many one-shot
 * heartbeats are pending (the agent waits on purpose for each), and `paused` whether the run is paused (a rate limit, a control outage), which is no stop either. Each time the run comes to a stop after its first turn, `nudge` is asked to send nudge number `n` and answers
 * whether it did. There is no cap: each stop is nudged, as often as it comes, until the run's time is up (the run's spend cap is the only other bound). Without `pacing` each is nudged at once.
 * With it, a stop is nudged only after it has lasted `pacing.waitMs` once the main conversation's last `pacing.after` turns made no tool call: `replied` hears each of its replies, and
 * the replies before a stop are one turn. Anything that ends the stop first, an event that starts a turn among them, takes the place of the nudge. `later` runs a function after a delay and answers a cancel.
 * The nudge's text, with the facts the harness knows of the run, is the main loop's (`eventText`, `run-facts.ts`).
 * `stoppedMs` is the time stopped so far, in all. After `stop` no nudge is asked for and no more time is counted.
 */
export type Stops = Activity & {
	executions(live: number): void;
	heartbeats(pending: number): void;
	paused(paused: boolean): void;
	replied(toolCalls: boolean): void;
	sent(): number;
	stoppedMs(): number;
	stop(): void;
};

/** Nudge pacing, off by default (ADR-0042 has every stop nudged at once): after how many turns in a row with no tool call a stop waits, and how long. */
export type NudgePacing = { after: number; waitMs: number };

type Later = (ms: number, run: () => void) => () => void;

const timer: Later = (ms, run) => {
	const handle = setTimeout(run, ms);

	return () => clearTimeout(handle);
};

export type StopsOptions = { activity?: Activity; now?: () => number; pacing?: NudgePacing; later?: Later };

export const openStops = (nudge: (n: number) => boolean, { activity, now = () => performance.now(), pacing, later = timer }: StopsOptions = {}): Stops => {
	let running = 0;
	let executions = 0;
	let heartbeats = 0;
	let paused = false;
	let started = false;
	let ended = false;
	let stoppedSince: number | null = null;
	let earlier = 0;
	let sent = 0;
	let textOnly = 0;
	let replies: "none" | "text" | "tools" = "none";
	let waiting: (() => void) | null = null;

	const send = (): void => {
		if (nudge(sent + 1)) sent += 1;
	};

	const settle = (): void => {
		const stopped = started && !ended && running === 0 && executions === 0 && heartbeats === 0 && !paused;

		if (stoppedSince !== null && !stopped) {
			earlier += now() - stoppedSince;
			stoppedSince = null;
			waiting?.();
			waiting = null;
		} else if (stoppedSince === null && stopped) {
			stoppedSince = now();

			if (replies !== "none") textOnly = replies === "tools" ? 0 : textOnly + 1;
			replies = "none";

			if (pacing === undefined || textOnly < pacing.after) send();
			else
				waiting = later(pacing.waitMs, () => {
					waiting = null;
					send();
				});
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
		heartbeats: (pending) => {
			heartbeats = pending;
			settle();
		},
		paused: (on) => {
			paused = on;
			settle();
		},
		replied: (toolCalls) => {
			if (toolCalls) replies = "tools";
			else if (replies === "none") replies = "text";
		},
		sent: () => sent,
		stoppedMs: () => earlier + (stoppedSince === null ? 0 : now() - stoppedSince),
		stop: () => {
			ended = true;
			settle();
		},
	};
};
