import type { GameEvent } from "../../mcsdk/src/public-events.ts";

/** How far apart in time a death and the game's chat line for it may be. */
export const DEATH_LINE_MS = 2000;

type ServerLine = Extract<GameEvent, { kind: "server" }>;

type Claim = { at: number; line: string | null; claimed: PromiseWithResolvers<string | null> };

/**
 * Pairs each death with the line the game puts in chat for it, such as `lamo_b was slain by Zombie`: a server line that starts with the player's name, at most
 * `DEATH_LINE_MS` from the death's `death` event, as the journal has both. A server line that a death takes is not chat: `chat` answers false for it, after
 * holding it up to `DEATH_LINE_MS` for a death that may come after it. `line` answers a death's line, or null when none came within `DEATH_LINE_MS`.
 */
export const openDeathLines = (player: string | null, windowMs = DEATH_LINE_MS) => {
	const deaths = new Map<number, Claim>();
	const held = new Set<{ at: number; text: string; take: (taken: boolean) => void }>();
	const near = (a: number, b: number): boolean => Math.abs(a - b) <= windowMs;

	const claim = (seq: number, at: number): Claim => {
		let found = deaths.get(seq);

		if (found === undefined) {
			found = { at, line: null, claimed: Promise.withResolvers() };
			deaths.set(seq, found);
			const settled = found;

			setTimeout(() => settled.claimed.resolve(settled.line), Math.max(0, at + windowMs - Date.now()));
		}

		return found;
	};

	return {
		/** A server line from the journal; answers whether it is chat, not a death's line. */
		chat: (event: ServerLine): Promise<boolean> => {
			if (player === null || !event.text.startsWith(`${player} `)) return Promise.resolve(true);
			const at = Date.parse(event.time);
			const death = [...deaths.values()].find((entry) => entry.line === null && near(entry.at, at));

			if (death !== undefined) {
				death.line = event.text;
				death.claimed.resolve(event.text);

				return Promise.resolve(false);
			}

			const { promise, resolve } = Promise.withResolvers<boolean>();
			const entry = { at, text: event.text, take: (taken: boolean) => resolve(!taken) };

			held.add(entry);
			setTimeout(
				() => {
					if (held.delete(entry)) entry.take(false);
				},
				Math.max(0, at + windowMs - Date.now()),
			);

			return promise;
		},
		/** A `death` event from the journal. */
		death: ({ seq, time }: GameEvent): void => {
			const death = claim(seq, Date.parse(time));
			const line = [...held].find((entry) => near(entry.at, death.at));

			if (death.line !== null || line === undefined) return;
			held.delete(line);
			line.take(true);
			death.line = line.text;
			death.claimed.resolve(line.text);
		},
		/** The death line of the death whose event was `seq` at `at`, once it is known or `DEATH_LINE_MS` passed. */
		line: (seq: number, at: string): Promise<string | null> => claim(seq, Date.parse(at)).claimed.promise,
	};
};
