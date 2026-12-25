import type { ConversationId } from "@earendil-works/pi-durable";
import type { StateDump } from "../../../mcsdk/src/public.ts";
import type { openFacts } from "../run-facts.ts";
import type { Runtime } from "../runtime.ts";
import { playClock } from "./event-text.ts";

/** The player's state as the conversations are sent it, from the newest frame (`Runtime.state`), and when it was last read. */
export type StateDumps = {
	/** The state the newest frame shows, `null` when the client does not answer, which the run's facts hear: they tell what a death took from the inventory last read before it. */
	read(): Promise<StateDump | null>;
	/** When the player's state was last read, for the reads a hit brings. */
	lastRead(): number;
	/**
	 * With the state dump on, `text` and the state `dump` headed by the play time elapsed and left; nothing of it when `conversation` was sent the same dump last, which
	 * the agent reads as unchanged; and that the state is unavailable when the client did not answer, `dump` null. `text` alone with the state dump off.
	 */
	stated(text: string, dump: string | null, conversation: ConversationId): string;
	/** `text` as `stated` gives it with the state the newest frame shows, read only with the state dump on. */
	withState(text: string, conversation: ConversationId): Promise<string>;
	/** Forgets the state `conversation` was sent last: a compaction of it may have dropped it. */
	forget(conversation: ConversationId): void;
};

/** The state dumps of a run, with the state dump on (`stateDump`) or off, and the run's play time elapsed and left (`clock`). */
export const openStateDumps = (
	runtime: Pick<Runtime, "state">,
	facts: Pick<ReturnType<typeof openFacts>, "read">,
	stateDump: boolean,
	clock: { playedMs: () => number; leftMs: () => number },
): StateDumps => {
	let lastRead = Number.NEGATIVE_INFINITY;
	/** The state text each conversation was sent last. */
	const sent = new Map<ConversationId, string>();

	const read = async (): Promise<StateDump | null> => {
		lastRead = Date.now();
		const dump = await runtime.state();

		if (dump !== null) facts.read(Date.now(), dump.state);

		return dump;
	};

	const stated = (text: string, dump: string | null, conversation: ConversationId): string => {
		if (!stateDump) return text;
		const time = `${playClock(clock.playedMs())} elapsed, ${playClock(Math.max(0, clock.leftMs()))} left`;

		if (dump === null) {
			sent.delete(conversation);

			return `${text}\n\nState unavailable (${time}): the client did not answer.`;
		}

		if (sent.get(conversation) === dump) return text;
		sent.set(conversation, dump);

		return `${text}\n\nState (${time}): ${dump}`;
	};

	return {
		read,
		lastRead: () => lastRead,
		stated,
		withState: async (text, conversation) => (stateDump ? stated(text, (await read())?.text ?? null, conversation) : text),
		forget: (conversation) => void sent.delete(conversation),
	};
};
