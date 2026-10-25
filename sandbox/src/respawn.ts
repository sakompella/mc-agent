import type { GameEvent } from "../../mcsdk/src/events.ts";
import type { Observation } from "../../mcsdk/src/types.ts";
import type { EventStream } from "./events.ts";
import type { ActionOutcome } from "./protocol.ts";

/** How long the death screen stays up before the runtime presses respawn, so its frame is kept and agent code may see it first. */
export const RESPAWN_DELAY_MS = 1000;

/**
 * One death as the broker handled it: the sequence and time of its `death` event in the journal, the frame kept from the death screen (null when the client gave none),
 * and what became of the respawn press (null with auto-respawn off, when agent code presses respawn itself).
 */
export type Death = { seq: number; at: string; frame: string | null; respawn: ActionOutcome | null };

export type DeathWatch = {
	events: Pick<EventStream, "read">;
	observe: () => Promise<Observation | null>;
	/** Keeps the death screen's frame viewable however many frames are observed after it, until `KEPT_DEATH_FRAMES` newer deaths. */
	keep: (observation: Observation) => void;
	/** Presses respawn; null leaves the death screen to agent code. */
	respawn: (() => Promise<ActionOutcome>) | null;
	/** Hears each death once it is handled: after the press, or at once with auto-respawn off. */
	onDeath: (death: Death) => void;
};

/** Follows the run's event journal from its start, so a run that starts on the death screen handles that death too, and handles each `death` in turn. `stop` resolves once the death being handled, if any, is done. */
export const watchDeaths = (watch: DeathWatch) => {
	let watching = true;

	const handle = async ({ seq, time }: GameEvent): Promise<Death> => {
		const observation = await watch.observe();

		if (observation !== null) watch.keep(observation);
		const seen = { seq, at: time, frame: observation?.frame ?? null };

		if (watch.respawn === null) return { ...seen, respawn: null };
		await Bun.sleep(RESPAWN_DELAY_MS);

		return { ...seen, respawn: await watch.respawn() };
	};

	const follow = async (): Promise<void> => {
		let cursor = 0;

		while (watching) {
			const batch = await watch.events.read(cursor, 1000);

			cursor = batch.cursor;

			for (const event of batch.events) if (watching && event.kind === "death") watch.onDeath(await handle(event));
		}
	};

	const following = follow();

	return {
		stop: async () => {
			watching = false;
			await following;
		},
	};
};
