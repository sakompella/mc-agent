import type { GameEvent } from "../../mcsdk/src/public-events.ts";
import { NOTE_LIMITS } from "./protocol.ts";

export type Note = Extract<GameEvent, { kind: "note" }>;

/** The notes of one delivery to the main conversation, oldest first, and how many waiting notes were dropped before them. */
export type NoteDelivery = { notes: readonly Note[]; dropped: number };

/**
 * The notes waiting to go into the main conversation. A delivery takes them all, but the notes of the deliveries in any `NOTE_LIMITS.windowMs` hold at most `NOTE_LIMITS.windowChars`
 * characters of text: past that, the oldest waiting notes are dropped. A delivery withdrawn before the conversation took it is put back, and its characters no longer count.
 */
export const openNotes = (now: () => number = Date.now) => {
	let waiting: Note[] = [];
	let dropped = 0;
	let taken: { at: number; chars: number; delivery: NoteDelivery }[] = [];

	return {
		add: (note: Note): void => {
			waiting.push(note);
		},

		take: (): NoteDelivery => {
			const at = now();

			taken = taken.filter((delivery) => at - delivery.at < NOTE_LIMITS.windowMs);
			const room = NOTE_LIMITS.windowChars - taken.reduce((sum, delivery) => sum + delivery.chars, 0);
			let chars = waiting.reduce((sum, note) => sum + note.text.length, 0);

			while (chars > room) {
				chars -= waiting.shift()?.text.length ?? 0;
				dropped += 1;
			}

			const delivery = { notes: waiting, dropped };

			taken.push({ at, chars, delivery });
			waiting = [];
			dropped = 0;

			return delivery;
		},

		putBack: (delivery: NoteDelivery): void => {
			taken = taken.filter((other) => other.delivery !== delivery);
			waiting = [...delivery.notes, ...waiting];
			dropped += delivery.dropped;
		},
	};
};

/** A delivery as the main conversation reads it: one note as `Note from PROGRAM: text`; several, or any dropped, as `Notes from programs:` and a line `HH:MM:SS PROGRAM: text` (UTC) for each, after `N notes dropped` when some were. */
export const notesText = ({ notes, dropped }: NoteDelivery): string => {
	const from = (note: Note): string => `${note.program ?? note.execution}: ${note.text}`;
	const [only] = notes;

	if (only !== undefined && notes.length === 1 && dropped === 0) return `Note from ${from(only)}`;

	return ["Notes from programs:", ...(dropped === 0 ? [] : [`${dropped} ${dropped === 1 ? "note" : "notes"} dropped`]), ...notes.map((note) => `${note.time.slice(11, 19)} ${from(note)}`)].join("\n");
};
