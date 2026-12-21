import type { EventEmitter } from "node:events";

/** How a run is ended from outside: its caller says it is over (`finish`), or stops it at once (`stop`). */
export type RunEnds = { finish?: () => void; stop: () => void };

/** The end each signal asks for: SIGUSR1 finishes a run, SIGINT and SIGTERM stop it. */
const ENDS = { SIGUSR1: "finish", SIGINT: "stop", SIGTERM: "stop" } as const;

/**
 * Binds `signals` and unhandled rejections on `process` before a run starts, so none of them ends the process without the run's cleanup. One that comes
 * before the run started is acted on once it has, with the ends the returned function is given; a stop wins over a finish. An unhandled rejection is logged
 * and stops the run.
 */
export const bindRunEnds = (process: Pick<EventEmitter, "on">, signals: readonly (keyof typeof ENDS)[]): ((ends: RunEnds) => void) => {
	let ends: RunEnds | null = null;
	const asked = new Set<keyof RunEnds>();

	const ask = (end: keyof RunEnds): void => {
		if (ends === null) asked.add(end);
		else ends[end]?.();
	};

	for (const signal of signals) process.on(signal, () => ask(ENDS[signal]));
	process.on("unhandledRejection", (reason) => {
		console.error(`unhandled rejection; stopping the run: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`);
		ask("stop");
	});

	return (started) => {
		ends = started;

		if (asked.has("stop")) started.stop();
		else if (asked.has("finish")) started.finish?.();
	};
};
