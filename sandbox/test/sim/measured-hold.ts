import type { CommandId } from "../../src/bridge/ids.ts";
import type { Displacement } from "../../../mcsdk/src/public.ts";

type Feet = { x: number; y: number; z: number };

/** Blocks the feet move in one tick under which the mod counts the player as at rest. */
const REST_STEP = 0.01;

/** The longest the mod measures on after a hold's keys are released. */
const SETTLE_CAP_MS = 1000;

/** A measurement that ended: how far the feet moved over the hold the command started, to a tenth of a block. */
export type Measured = { commandId: CommandId; moved: Displacement };

/**
 * The measured hold running now, as the mod keeps it: the command that started it, where the feet were then, when its keys are due up, and once they
 * are up, when they went and where the feet were at the last tick, to tell when the player is at rest.
 */
export class MeasuredHold {
	private span: { commandId: CommandId; from: Feet; until: number; releasedAt: number | null; last: Feet } | null = null;

	/** Starts measuring the hold `commandId` from `feet` until `until`, ending the measurement before it there. */
	start(commandId: CommandId, feet: Feet, until: number): Measured | null {
		const ended = this.end(feet);
		this.span = { commandId, from: feet, until, releasedAt: null, last: feet };

		return ended;
	}

	/** An unmeasured hold sent while the measured one's keys are still down keeps them down until `deadline`. */
	extend(deadline: number): void {
		if (this.span !== null && this.span.releasedAt === null) this.span.until = Math.max(this.span.until, deadline);
	}

	/** True when a measured hold's keys are due up by `now`. */
	due(now: number): boolean {
		return this.span !== null && this.span.until <= now;
	}

	/** Marks the measured hold's keys released, if one runs and they were not yet. */
	release(now: number, feet: Feet): void {
		if (this.span === null || this.span.releasedAt !== null) return;
		this.span.releasedAt = now;
		this.span.last = feet;
	}

	/** Ends a released measurement at the first tick after its release where the feet barely moved, or a second after the release, as the mod does. */
	settle(now: number, feet: Feet): Measured | null {
		if (this.span === null || this.span.releasedAt === null) return null;
		const { last, releasedAt } = this.span;

		if (Math.hypot(feet.x - last.x, feet.y - last.y, feet.z - last.z) < REST_STEP || now >= releasedAt + SETTLE_CAP_MS) return this.end(feet);
		this.span.last = feet;

		return null;
	}

	/** Drops the measurement, if one runs, without an end. */
	clear(): void {
		this.span = null;
	}

	/** Ends the measurement, if one runs, with the feet at `to`. */
	end(to: Feet): Measured | null {
		if (this.span === null) return null;
		const { commandId, from } = this.span;
		const tenths = (blocks: number): number => Math.round(blocks * 10) / 10;
		this.span = null;

		return { commandId, moved: { dx: tenths(to.x - from.x), dy: tenths(to.y - from.y), dz: tenths(to.z - from.z) } };
	}
}
