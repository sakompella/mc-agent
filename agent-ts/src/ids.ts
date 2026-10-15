import { Result, TaggedError } from "better-result";

/**
 * Opaque ids, bounded text and bounded numbers. Raw values become these at the boundary (tool arguments, operator commands, the bridge).
 * Past it, code holds the branded value and never checks it again.
 */
declare const tag: unique symbol;

export type Brand<T, Name extends string> = T & { readonly [tag]: Name };

export type Id<Name extends string> = Brand<string, Name>;

export type SessionId = Id<"Session">;

export type ChatSendId = Id<"ChatSend">;

export type ActionId = Id<"Action">;

export type ObservationId = Id<"Observation">;

export type DecisionId = Id<"Decision">;

export type CommandId = Id<"Command">;

export type BootId = Id<"Boot">;

export type ControlSessionId = Id<"ControlSession">;

export type VisualAnchorId = Id<"VisualAnchor">;

/** Counts changes of one kind of state. A decision made under an older revision is stale. */
export type Revision = Brand<number, "Revision">;

/** The position of an event in the session journal. Strictly increasing from 1. */
export type EventId = Brand<number, "EventId">;

/** Milliseconds on the process clock of one boot. Never compare two instants from different boots. */
export type Instant = Brand<number, "Instant">;

/** Milliseconds on the bridge's monotonic clock, as it reports them. */
export type BridgeInstant = Brand<number, "BridgeInstant">;

/** The input authority generation. A newer generation revokes every older one. */
export type ControlFence = Brand<number, "ControlFence">;

export type DurationMs = Brand<number, "DurationMs">;

export type BoundedText = Brand<string, "BoundedText">;

/** A value that did not survive parsing at a boundary. */
export class BadValue extends TaggedError("BadValue")<{ field: string; message: string }> {}

const bad = (field: string, message: string): Result<never, BadValue> => Result.err(new BadValue({ field, message }));

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

export function parseId<Name extends string>(field: string, raw: string): Result<Id<Name>, BadValue> {
	// SAFETY: the pattern accepted the text, so it is a well-formed id.
	return ID_PATTERN.test(raw) ? Result.ok(raw as Id<Name>) : bad(field, "is not an id");
}

/** The harness makes its own ids from a counter in the session state, so replay makes the same ids. */
// SAFETY: the harness mints ids from its own prefix and a counter.
export const mintId = <Name extends string>(prefix: string, n: number): Id<Name> => `${prefix}${n}` as Id<Name>;

// SAFETY: an instant is a count of milliseconds on one boot's clock; the brand only stops mixing boots.
export const instant = (ms: number): Instant => ms as Instant;

// SAFETY: a bridge instant is a count of milliseconds on the bridge clock; the brand only stops mixing clocks.
export const bridgeInstant = (ms: number): BridgeInstant => ms as BridgeInstant;

// SAFETY: adding milliseconds to an instant is an instant of the same boot.
export const plus = (at: Instant, ms: number): Instant => (at + ms) as Instant;

// SAFETY: callers pass a bounded count of milliseconds, or one from parseDuration.
export const duration = (ms: number): DurationMs => ms as DurationMs;

// SAFETY: session ids come from the harness or the operator, not from a model.
export const sessionId = (raw: string): SessionId => raw as SessionId;

// SAFETY: boot ids name a process or a bridge start and are made by the code that starts them.
export const bootId = (raw: string): BootId => raw as BootId;

// SAFETY: chat send ids are made from the id of the journal event that said the text.
export const chatSendId = (raw: string): ChatSendId => raw as ChatSendId;

// SAFETY: command ids are made by the input controller from an action id and a counter.
export const commandId = (raw: string): CommandId => raw as CommandId;

// SAFETY: control session ids come from the bridge.
export const controlSessionId = (raw: string): ControlSessionId => raw as ControlSessionId;

// SAFETY: observation ids are made by the hub from its boot id and a counter.
export const observationId = (raw: string): ObservationId => raw as ObservationId;

// SAFETY: anchor ids are made from a frame number.
export const visualAnchorId = (raw: string): VisualAnchorId => raw as VisualAnchorId;

// SAFETY: a decision id is a counter value in the session.
export const decisionId = (n: number): DecisionId => mintId<"Decision">("d", n);

export const elapsed = (from: Instant, to: Instant): number => to - from;

// SAFETY: revisions are counters.
export const revision = (n: number): Revision => n as Revision;

// SAFETY: the next counter value is a revision.
export const nextRevision = (r: Revision): Revision => (r + 1) as Revision;

// SAFETY: event ids are counters in the journal.
export const eventId = (n: number): EventId => n as EventId;

// SAFETY: fences are counters.
export const fence = (n: number): ControlFence => n as ControlFence;

// SAFETY: the next counter value is a fence.
export const nextFence = (f: ControlFence): ControlFence => (f + 1) as ControlFence;

/** The limits of text the agent or a person wrote. Longer text is clipped, never refused: a long reason is not unsafe. */
export const TEXT = { reason: 200, note: 300, message: 500, chat: 256, notes: 6000, name: 60 } as const;

const CONTROL = /\p{Cc}+/gu;

/** Text with control characters and runs of space turned into one space, clipped to `max` characters. An error when nothing is left. */
export function parseText(field: string, raw: string, max: number): Result<BoundedText, BadValue> {
	const cleaned = raw.replace(CONTROL, " ").replace(/\s+/g, " ").trim();

	if (cleaned === "") return bad(field, "is empty");

	// SAFETY: the text was cleaned, is not empty and was clipped to the bound.
	return Result.ok((cleaned.length <= max ? cleaned : `${cleaned.slice(0, max - 1)}…`) as BoundedText);
}

/** Free text that keeps its line breaks, such as the notes. Only control characters other than newline are removed. */
export function parseBlock(field: string, raw: string, max: number): Result<BoundedText, BadValue> {
		const cleaned = raw.replace(/[^\P{Cc}\n]+/gu, " ").trim();

	if (cleaned === "") return bad(field, "is empty");

	// SAFETY: the text was cleaned, is not empty and was clipped to the bound.
	return Result.ok((cleaned.length <= max ? cleaned : `${cleaned.slice(0, max - 1)}…`) as BoundedText);
}

/** Text from the harness itself. It is never empty, so it cannot fail. */
// SAFETY: a dash is a non-empty, short text.
const PLACEHOLDER = "-" as BoundedText;

export const text = (raw: string, max: number = TEXT.note): BoundedText => parseText("text", raw, max).unwrapOr(PLACEHOLDER);

export type DurationBounds = { readonly min: number; readonly max: number };

export const DURATION = { review: { min: 1_000, max: 120_000 }, wait: { min: 500, max: 600_000 } } as const;

export function parseDuration(field: string, raw: number, bounds: DurationBounds): Result<DurationMs, BadValue> {
	// SAFETY: the test on the same line is the bound.
	return Number.isInteger(raw) && raw >= bounds.min && raw <= bounds.max ? Result.ok(raw as DurationMs) : bad(field, `must be a whole number from ${bounds.min} to ${bounds.max}`);
}

export function parseOneOf<const T extends string>(field: string, raw: string, options: readonly T[]): Result<T, BadValue> {
	const found = options.find((option) => option === raw);

	return found === undefined ? bad(field, `must be one of ${options.join(", ")}`) : Result.ok(found);
}

export function parseNumberOneOf<const T extends number>(field: string, raw: number, options: readonly T[]): Result<T, BadValue> {
	const found = options.find((option) => option === raw);

	return found === undefined ? bad(field, `must be one of ${options.join(", ")}`) : Result.ok(found);
}
