import type { Clock } from "./bridge/clock.ts";
import type { ControlLoss } from "./bridge/port.ts";

/** The most time a run may go without the bridge's control session, over all its control outages, before it fails. */
export const CONTROL_OUTAGE_MS = 120_000;

/** How long to wait before each try to take control back after the first, which goes at once; the last wait repeats. */
const RETRY_MS = [250, 500, 1000, 2000] as const;

/**
 * Why an outage ended without control back: the bridge gave the run's time to no one for `limitMs` in all (`limit`), another sender holds the bridge
 * (`foreign`), input could not be held back (`unheld`), or game input closed for good during the outage (`closed`).
 */
export type GiveUp = "limit" | "foreign" | "unheld" | "closed";

export type OutageEffects = {
	/** Holds every execution's input back and pauses the run; false when input could not be held back. */
	hold(): Promise<boolean>;
	/** Ends the pause `hold` started. */
	release(): Promise<void>;
	/** Takes a new control session after `loss`. */
	retake(loss: ControlLoss): Promise<"taken" | "foreign" | "failed">;
	/** Whether game input closed for good. */
	closed(): boolean;
	/** The outage started: input is held back. */
	began(loss: ControlLoss): void;
	/** Control is back after `pausedMs`; input is still held back. */
	regained(loss: ControlLoss, pausedMs: number): void;
	gaveUp(loss: ControlLoss, pausedMs: number, why: GiveUp): void;
};

/**
 * A run's control outages. A lost control session pauses the run, input held back, while control is taken back at once and then after each retry wait,
 * and resumes it once it is back. Past `limitMs` without control over all outages, or when another sender holds the bridge, the outage is given up on and
 * the run stays paused; once game input closed for good it is given up on and the pause ends, so the post-run turn is not held up.
 * Losses come one at a time: a session is lost only after it was taken.
 */
export const controlOutages = (clock: Clock, effects: OutageEffects, limitMs: number = CONTROL_OUTAGE_MS) => {
	let spentMs = 0;

	return {
		async lost(loss: ControlLoss): Promise<void> {
			const started = clock.now();
			const pausedMs = (): number => clock.now() - started;

			if (!(await effects.hold())) return effects.gaveUp(loss, pausedMs(), "unheld");
			effects.began(loss);

			for (let attempt = 0; ; attempt++) {
				if (attempt > 0) await clock.sleep(Math.max(0, Math.min(RETRY_MS[Math.min(attempt, RETRY_MS.length) - 1] ?? 0, limitMs - spentMs - pausedMs())));

				if (effects.closed()) {
					effects.gaveUp(loss, pausedMs(), "closed");
					await effects.release();

					return;
				}

				if (spentMs + pausedMs() >= limitMs) return effects.gaveUp(loss, pausedMs(), "limit");
				const taken = await effects.retake(loss);

				if (taken === "foreign") return effects.gaveUp(loss, pausedMs(), "foreign");

				if (taken === "taken") {
					const paused = pausedMs();
					spentMs += paused;
					effects.regained(loss, paused);
					await effects.release();

					return;
				}
			}
		},
	};
};
