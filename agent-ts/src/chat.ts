import type { JsonValue } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { Result, TaggedError } from "better-result";
import { Value } from "typebox/value";
import type { BoundedText, BootId } from "./ids.ts";
import { bootId, TEXT, text } from "./ids.ts";

/**
 * Chat as the lamo mod serves it (`mod/README.md` "Chat", ADR-0024). The mod numbers each message it receives from 1 within its boot.
 * One message is one arrival, and an arrival is identified by its boot and number, never by its text: two identical texts are two arrivals.
 */
export type ChatArrival = {
	boot: BootId;
	seq: number;
	/** The player name from the message's sender profile. Null for a system message. */
	sender: BoundedText | null;
	/** The sender is this agent's own player, known by the profile id, not by text. */
	own: boolean;
	text: BoundedText;
};

/** The last arrival the session has taken in. */
export type ChatCursor = { boot: BootId; seq: number };

/**
 * `oldest` is the number of the oldest arrival the mod still holds, or `newest + 1` when it holds none: the arrivals from `after + 1` to
 * `oldest - 1` of a read after `after` were dropped. `events` are those after the cursor of the read, oldest first.
 */
export type ChatRead = { boot: BootId; oldest: number; newest: number; events: readonly ChatArrival[] };

/** A chat message the agent sent. Its id is made from the journal, so a send repeated after a restart carries the same id. */
export type ChatSent = { duplicate: boolean };

export class BadChat extends TaggedError("BadChat")<{ message: string }> {}

const WireEvent = Type.Object({ seq: Type.Integer({ minimum: 1 }), sender: Type.Union([Type.Null(), Type.String()]), own: Type.Boolean(), text: Type.String() }, { additionalProperties: false });

const WireRead = Type.Object({ boot: Type.String({ minLength: 1 }), oldest: Type.Integer({ minimum: 1 }), newest: Type.Integer({ minimum: 0 }), events: Type.Array(WireEvent) }, { additionalProperties: false });

const WireSent = Type.Object({ ok: Type.Literal(true), id: Type.String(), duplicate: Type.Boolean() }, { additionalProperties: false });

/** The body of `GET /chat`. Text is bounded here, since the mod's own bound is not a promise this side can rely on. */
export function parseChatRead(raw: JsonValue): Result<ChatRead, BadChat> {
	if (!Value.Check(WireRead, raw)) return Result.err(new BadChat({ message: "GET /chat did not answer chat events" }));
	const boot = bootId(raw.boot);

	return Result.ok({
		boot,
		oldest: raw.oldest,
		newest: raw.newest,
		events: raw.events.map((e) => ({ boot, seq: e.seq, sender: e.sender === null ? null : text(e.sender, TEXT.name), own: e.own, text: text(e.text, TEXT.message) })),
	});
}

export function parseChatSent(raw: JsonValue): Result<ChatSent, BadChat> {
	return Value.Check(WireSent, raw) ? Result.ok({ duplicate: raw.duplicate }) : Result.err(new BadChat({ message: "POST /chat did not answer a send" }));
}

/** Whether a position is past the cursor: a new boot, or a later number in the same boot. */
export const isAhead = (cursor: ChatCursor | null, boot: BootId, seq: number): boolean => cursor === null || cursor.boot !== boot || seq > cursor.seq;

/** What a read adds to the journal, in order: a sync event, if the cursor has to jump, then the arrivals. */
export type ChatIntake = {
	sync: { kind: "chat-start"; boot: BootId; after: number } | { kind: "chat-gap"; boot: BootId; after: number; lost: number | null } | null;
	arrivals: readonly ChatArrival[];
};

/**
 * What a read of the mod's chat adds to the journal. The read was made `after` the cursor's number, or after 0 when the boot is not the
 * cursor's. A run's first read takes no arrival: it only marks where the run starts, so messages from before it are not its own. A new
 * boot or dropped arrivals are a gap: the session cannot know what it missed, and says so.
 */
export function chatIntake(cursor: ChatCursor | null, read: ChatRead): ChatIntake {
	const { boot, oldest, newest } = read;
	const ordered = [...read.events].sort((a, b) => a.seq - b.seq);

	if (cursor === null) return { sync: { kind: "chat-start", boot, after: newest }, arrivals: [] };

	if (cursor.boot !== boot) return { sync: { kind: "chat-gap", boot, after: oldest - 1, lost: null }, arrivals: ordered };
	const lost = Math.max(0, oldest - 1 - cursor.seq);

	return { sync: lost > 0 ? { kind: "chat-gap", boot, after: oldest - 1, lost } : null, arrivals: ordered.filter((e) => e.seq > cursor.seq) };
}

/** The arrival as a journal event, or null when the session already has it. The journal gets each arrival once. */
export const chatEventFor = (cursor: ChatCursor | null, arrival: ChatArrival): { kind: "chat"; arrival: ChatArrival } | null => (isAhead(cursor, arrival.boot, arrival.seq) ? { kind: "chat", arrival } : null);

/** The one place a chat message becomes text for the model. Every sender is worded the same way. */
export const chatNotice = (arrival: ChatArrival): string => (arrival.sender === null ? `The game's chat showed: "${arrival.text}"` : `${arrival.sender} wrote in chat: "${arrival.text}"`);

/** The conversation's key for an arrival, so a delivery repeated after a crash is the same input and not a second one. */
export const chatRequestId = (arrival: Pick<ChatArrival, "boot" | "seq">): string => `chat-${arrival.boot}-${arrival.seq}`;
