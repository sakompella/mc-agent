import type { ConversationId } from "@earendil-works/pi-durable";
import type { StateDump } from "../../../mcsdk/src/public.ts";
import type { openFacts } from "../run-facts.ts";
import type { Runtime } from "../runtime.ts";

/** The player's state as the conversations are sent it, from the newest frame (`Runtime.state`), and when it was last read. */
export type StateDumps = {
	/** The state the newest frame shows, `null` when the client does not answer, which the run's facts hear: they tell what a death took from the inventory last read before it. */
	read(): Promise<StateDump | null>;
	/** When the player's state was last read, for the reads a hit brings. */
	lastRead(): number;
	/** `text` and the state `dump`; `text` alone with no dump, or when `conversation` was sent the same dump last. */
	stated(text: string, dump: string | null, conversation: ConversationId): string;
	/** `text` and, with the state dump on, the state the newest frame shows, when the client answers, and nothing of it when `conversation` was sent the same last. */
	withState(text: string, conversation: ConversationId): Promise<string>;
	/** Forgets the state `conversation` was sent last: a compaction of it may have dropped it. */
	forget(conversation: ConversationId): void;
};

/** The state dumps of a run, with the state dump on (`stateDump`) or off. */
export const openStateDumps = (runtime: Pick<Runtime, "state">, facts: Pick<ReturnType<typeof openFacts>, "read">, stateDump: boolean): StateDumps => {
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
		if (dump === null) return text;

		if (sent.get(conversation) === dump) return text;
		sent.set(conversation, dump);

		return `${text}\n\nState: ${dump}`;
	};

	return {
		read,
		lastRead: () => lastRead,
		stated,
		withState: async (text, conversation) => stated(text, stateDump ? ((await read())?.text ?? null) : null, conversation),
		forget: (conversation) => void sent.delete(conversation),
	};
};
