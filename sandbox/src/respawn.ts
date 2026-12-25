import type { Observation } from "../../mcsdk/src/public.ts";
import type { GameEvent } from "../../mcsdk/src/public-events.ts";
import type { EventStream } from "./events.ts";
import type { ActionOutcome } from "./protocol.ts";

/** How long the death screen stays up before the runtime presses respawn, so its frame is kept and agent code may see it first. */
export const RESPAWN_DELAY_MS = 1000;

/** How long the client may still show the death screen after an applied press, until the server answers it. */
const RESPAWN_SHOWN_MS = 3000;

/** How many times the runtime presses respawn for one death when a press ends with its application unknown. */
export const RESPAWN_PRESSES = 3;

/**
 * One death as the broker handled it: the sequence and time of its `death` event in the journal, the frame kept from the death screen (null when the client gave none or the run has frames off),
 * and what became of the respawn press.
 */
export type Death = { seq: number; at: string; frame: string | null; respawn: ActionOutcome };

export type DeathWatch = {
	events: Pick<EventStream, "read">;
	observe: () => Promise<Observation | null>;
	/** What the client shows now, without a picture; null when it gives no frame. */
	look: () => Promise<Pick<Observation, "screen"> | null>;
	/** Keeps the death screen's frame viewable however many frames are observed after it, until `KEPT_DEATH_FRAMES` newer deaths. */
	keep: (observation: Observation) => void;
	respawn: () => Promise<ActionOutcome>;
	/** Hears each death once it is handled: after the press, when the client shows the game again. */
	onDeath: (death: Death) => void;
};

/** Follows the run's event journal from its start, so a run that starts on the death screen handles that death too, and handles each `death` in turn. `stop` resolves once the death being handled, if any, is done. */
export const watchDeaths = (watch: DeathWatch) => {
	let watching = true;

	const handle = async ({ seq, time }: GameEvent): Promise<Death> => {
		const observation = await watch.observe();

		if (observation !== null) watch.keep(observation);
		const seen = { seq, at: time, frame: observation === null || observation.png === undefined ? null : observation.frame };

		await Bun.sleep(RESPAWN_DELAY_MS);
		const respawn = await press();

		if (respawn.ok) await respawned();

		return { ...seen, respawn };
	};

	/** Whether a frame shows the client off the death screen. */
	const gameShown = async (): Promise<boolean> => {
		const shown = await watch.look();

		return shown !== null && shown.screen?.kind !== "death";
	};

	/** Waits for a frame without the death screen, up to `RESPAWN_SHOWN_MS`: the client shows one until the server answers the press, and what is told of the death reads the screen. */
	const respawned = async (): Promise<void> => {
		const until = performance.now() + RESPAWN_SHOWN_MS;

		while (watching && performance.now() < until && !(await gameShown())) await Bun.sleep(50);
	};

	/**
	 * The press shares the pulse slot with the program's own one-shot input, so a look, aim, tap or click sent just before the client's application of the press is seen supersedes it, and it ends `ApplicationUnknown`
	 * though the client applied it. A press outside the death screen does nothing, so an unknown one is pressed again.
	 */
	const press = async (): Promise<ActionOutcome> => {
		let outcome = await watch.respawn();

		for (let presses = 1; presses < RESPAWN_PRESSES && !outcome.ok && outcome.error.kind === "ApplicationUnknown"; presses++) outcome = await watch.respawn();

		return outcome;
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
