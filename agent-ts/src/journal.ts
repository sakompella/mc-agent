import { describeIntent, describeOutcome } from "./describe.ts";
import type { SessionEvent } from "./domain.ts";

/**
 * The journal as the agent may read it. Each event becomes lines of text about what the agent saw, was told and did. Events carry no
 * evaluator data, and these lines carry only what the events say, so a search can never turn any up.
 */
export function describeEvent(event: SessionEvent): string[] {
	switch (event.kind) {
		case "boot":
			return event.opening ? ["the program started", `the opening message: ${event.opening}`] : ["the program started"];
		case "visual": {
			const { signal } = event;

			if (signal.kind === "damage") return [`health dropped from ${signal.from} to ${signal.to}`];

			if (signal.kind === "death") return [`died: ${signal.seen}`];

			if (signal.kind === "screen") return [`the screen became ${signal.value}`];

			if (signal.kind === "tracking-lost") return ["lost sight of the target"];

			return ["the whole view changed"];
		}

		case "action":
			return event.state.kind === "terminal" ? [describeOutcome(event.state.action, event.state.outcome)] : [];
		case "chat":
			if (event.arrival.own) return [];

			return [event.arrival.sender === null ? `the game's chat showed: ${event.arrival.text}` : `${event.arrival.sender} wrote in chat: ${event.arrival.text}`];
		case "chat-gap":
			return [event.lost === null ? "chat was lost: the game client had restarted" : `chat was lost: ${event.lost} messages were dropped before I read them`];
		case "operator":
			return [`operator: ${event.command.kind}`];
		case "notes":
			return [`my notes became: ${event.text}`];
		case "say":
			return [`I said${event.claim ? " (claiming I finished something)" : ""}: ${event.text}`];
		case "instruction":
			return [event.instruction === null ? "I stopped the movement instruction" : `I told the movement controller: ${event.instruction.text}`];
		case "gui-handoff":
			return [`the GUI controller got the input${event.instruction === null ? "" : `: ${event.instruction}`}`];
		case "gui-finished":
			return [`the GUI controller ${event.ok ? "finished" : "gave up"}: ${event.outcome}`];
		case "direct":
			return [`I chose: ${describeIntent(event.proposal.intent)}`];
		case "hand-back":
			return [`the movement controller handed back (${event.reason}): ${event.why}`];
		case "timer":
			return [event.timer === "instruction-expired" ? "my movement instruction expired" : "nothing visibly changed for a while"];
		case "connection":
			return [`${event.what} ${event.state}`];
		case "compaction":
			return ["the conversation was compacted"];
		default:
			return [];
	}
}

export type JournalLine = { boot: number; at: number; text: string };

/** Every line of a journal, stamped with its boot and the clock of that boot. */
export function journalLines(events: readonly SessionEvent[]): JournalLine[] {
	const lines: JournalLine[] = [];
	let boot = 0;

	for (const event of events) {
		if (event.kind === "boot") boot += 1;

		for (const text of describeEvent(event)) lines.push({ boot, at: event.at, text });
	}

	return lines;
}

const words = (text: string): string[] => text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];

export const stampOf = (line: JournalLine): string => `b${line.boot} ${Math.floor(line.at / 60_000)}:${String(Math.floor((line.at % 60_000) / 1000)).padStart(2, "0")}`;

/** The lines that best match the query, in time order. A line needs at least one of its words. */
export function searchJournal(lines: readonly JournalLine[], query: string, limit: number): string[] {
	const wanted = new Set(words(query));

	const scored = lines.flatMap((line, index) => {
		const score = words(line.text).filter((w) => wanted.has(w)).length;

		return score > 0 ? [{ line, index, score }] : [];
	});

	const best = scored.sort((a, b) => b.score - a.score || b.index - a.index).slice(0, limit);

	return best.sort((a, b) => a.index - b.index).map((s) => `${stampOf(s.line)} ${s.line.text}`);
}
