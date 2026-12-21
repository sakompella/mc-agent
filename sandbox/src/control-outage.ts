import type { Clock } from "./bridge/clock.ts";
import type { ControlLoss } from "./bridge/port.ts";

/** The most time a run may go without the bridge's control session, over all its control outages, before it fails. */
export const CONTROL_OUTAGE_MS = 120_000;

/** How long to wait before each try to take control back after the first, which goes at once; the last wait repeats. */
const RETRY_MS = [250, 500, 1000, 2000] as const;

/**
 * Why an outage ended without control back: control was not back within `limitMs` over all outages (`limit`), another sender holds the bridge
 * (`foreign`), the lease's keeper itself failed, so no session can be kept (`keeper`), input could not be held back (`unheld`), or game input
 * closed for good during the outage (`closed`).
 */
export type GiveUp = "limit" | "foreign" | "keeper" | "unheld" | "closed";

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
 * the run stays paused; once game input closed for good it is given up on and the pause ends, so the post-run turn is not held up. A loss whose lease
 * keeper failed (its expiry unknown) is given up on at once: no session can be kept again. Losses are handled one at a time, in order: a session lost
 * before the pause of the outage before it ended waits for that end. After an outage given up on, later losses change nothing.
 */
export const controlOutages = (clock: Clock, effects: OutageEffects, limitMs: number = CONTROL_OUTAGE_MS) => {
	let spentMs = 0;
	let over = false;
	let previous: Promise<void> = Promise.resolve();

	const giveUp = (loss: ControlLoss, pausedMs: number, why: GiveUp): void => {
		over = why !== "closed";
		effects.gaveUp(loss, pausedMs, why);
	};

	const outage = async (loss: ControlLoss): Promise<void> => {
		if (over) return;

		if (loss.expiresAt === null) return giveUp(loss, 0, "keeper");
		const started = clock.now();
		const pausedMs = (): number => clock.now() - started;

		if (!(await effects.hold())) return giveUp(loss, pausedMs(), "unheld");
		effects.began(loss);

		/** Whether the outage ended, checked after every wait: game input closed for good, or the limit passed. */
		const ended = async (): Promise<boolean> => {
			if (effects.closed()) {
				giveUp(loss, pausedMs(), "closed");
				await effects.release();

				return true;
			}

			if (spentMs + pausedMs() < limitMs) return false;
			giveUp(loss, pausedMs(), "limit");

			return true;
		};

		for (let attempt = 0; ; attempt++) {
			if (attempt > 0) await clock.sleep(Math.min(RETRY_MS[Math.min(attempt, RETRY_MS.length) - 1] ?? 0, limitMs - spentMs - pausedMs()));

			if (await ended()) return;
			const taken = await effects.retake(loss);

			if (taken === "foreign") return giveUp(loss, pausedMs(), "foreign");

			if (await ended()) return;

			if (taken === "taken") {
				const paused = pausedMs();
				spentMs += paused;
				effects.regained(loss, paused);
				await effects.release();

				return;
			}
		}
	};

	return {
		lost(loss: ControlLoss): Promise<void> {
			const next = previous.then(() => outage(loss));
			previous = next;

			return next;
		},
	};
};
