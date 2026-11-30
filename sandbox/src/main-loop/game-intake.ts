import type { GameEvent, HurtCause } from "../../../mcsdk/src/public-events.ts";
import { openDeathLines } from "../death-lines.ts";
import type { openFacts } from "../run-facts.ts";
import { deliver, type LoopContext } from "./context.ts";

/** Hits of one cause with no attacker in view are told at most this often. */
const SAME_HURT_MS = 3000;

/** How long after a read of the player's state a hit brings another: the last read before a death shows what the player held. */
const HURT_READ_MS = 1000;

/** The intake of the game's events and deaths into the main conversation, until `stop`; `done` once it stopped reading. */
export type GameIntake = { stop(): void; readonly done: Promise<void> };

/**
 * Reads the run's event journal from its end now on, and hears the deaths the runtime handled, each told with the game's death line (`openDeathLines`). The
 * programs' notes go in with `deliverNote`, and the advancements in chat and the state reads a hit brings go to `facts`.
 */
export const openGameIntake = async (
	loop: LoopContext,
	facts: Pick<ReturnType<typeof openFacts>, "advancement">,
	deliverNote: (note: Extract<GameEvent, { kind: "note" }>) => Promise<boolean>,
): Promise<GameIntake> => {
	const { runtime, player } = loop.options;
	const { states } = loop;
	let reading = true;
	const head = await runtime.events.read(null, 0);
	const deathLines = openDeathLines(player);

	/** When the conversation was last told of a hit of each cause that had no attacker in view: fire and lava hurt every half second, and one line each time would drown the rest. */
	const toldHurt = new Map<HurtCause, number>();

	const worthTelling = (event: Extract<GameEvent, { kind: "hurt" }>): boolean => {
		if (event.attacker !== undefined) return true;
		const at = Date.parse(event.time);
		const last = toldHurt.get(event.cause);

		if (last !== undefined && at - last < SAME_HURT_MS) return false;
		toldHurt.set(event.cause, at);

		return true;
	};

	/** Chat from others, the programs' notes and whispers reach the conversation as they arrive, and so do hits and the loss of the connection; the player's own chat does not. */
	const readChat = async (): Promise<void> => {
		let cursor = head.cursor;

		while (reading) {
			const batch = await runtime.events.read(cursor, 1000);

			cursor = batch.cursor;

			for (const event of batch.events) {
				if (!reading) break;

				if (event.kind === "death") deathLines.death(event);

				if (event.kind === "server") facts.advancement(event.text);

				if (event.kind === "hurt" && Date.now() - states.lastRead() >= HURT_READ_MS) void states.read();

				if (event.kind === "chat" && !event.own) void deliver(loop, { kind: "chat", event });

				if (event.kind === "server") void deathLines.chat(event).then((chat) => (chat ? deliver(loop, { kind: "server", event }) : undefined));

				if (event.kind === "note") void deliverNote(event);

				if (event.kind === "whisper" && !event.own) void deliver(loop, { kind: "whisper", event });

				if (event.kind === "hurt" && worthTelling(event)) void deliver(loop, { kind: "hurt", event });

				if (event.kind === "disconnected") void deliver(loop, { kind: "disconnected", event });

				if (event.kind === "reconnected") void deliver(loop, { kind: "reconnected", event });
			}
		}
	};

	const done = readChat();

	runtime.deaths.listen((death) => void deathLines.line(death.seq, death.at).then((line) => deliver(loop, { kind: "death", death, line: line ?? `${player ?? "The player"} died` })));

	return {
		stop: () => {
			reading = false;
			runtime.deaths.listen(null);
		},
		done,
	};
};
