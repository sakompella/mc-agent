import { Result, TaggedError } from "better-result";

/**
 * Opaque ids, bounded text and branded numbers. Raw values become these at the boundary (tool arguments, operator commands, the bridge).
 * Past it, code holds the branded value and never checks it again.
 */
declare const tag: unique symbol;

export type Brand<T, Name extends string> = T & { readonly [tag]: Name };

export type Id<Name extends string> = Brand<string, Name>;

export type SessionId = Id<"Session">;

export type ChatSendId = Id<"ChatSend">;

export type ActionId = Id<"Action">;

export type ObservationId = Id<"Observation">;

export type CommandId = Id<"Command">;

export type BootId = Id<"Boot">;

export type ControlSessionId = Id<"ControlSession">;

/** Milliseconds on the process clock of one boot. Never compare two instants from different boots. */
export type Instant = Brand<number, "Instant">;

/** Milliseconds on the bridge's monotonic clock, as it reports them. */
export type BridgeInstant = Brand<number, "BridgeInstant">;

/** The input authority generation. A newer generation revokes every older one. */
export type ControlFence = Brand<number, "ControlFence">;

export type BoundedText = Brand<string, "BoundedText">;

/** A value that did not survive parsing at a boundary. */
class BadValue extends TaggedError("BadValue")<{ field: string; message: string }> {}

const bad = (field: string, message: string): Result<never, BadValue> => Result.err(new BadValue({ field, message }));

/** The harness makes its own ids from a counter in the session state, so replay makes the same ids. */
// SAFETY: the harness mints ids from its own prefix and a counter.
export const mintId = <Name extends string>(prefix: string, n: number): Id<Name> => `${prefix}${n}` as Id<Name>;

// SAFETY: an instant is a count of milliseconds on one boot's clock; the brand only stops mixing boots.
export const instant = (ms: number): Instant => ms as Instant;

// SAFETY: a bridge instant is a count of milliseconds on the bridge clock; the brand only stops mixing clocks.
export const bridgeInstant = (ms: number): BridgeInstant => ms as BridgeInstant;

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

export const elapsed = (from: Instant, to: Instant): number => to - from;

// SAFETY: fences are counters.
export const fence = (n: number): ControlFence => n as ControlFence;

/** The limits of text the agent or a person wrote. Longer text is clipped, never refused: a long reason is not unsafe. */
export const TEXT = { note: 300, message: 500, name: 60 } as const;

const CONTROL = /\p{Cc}+/gu;

/** Text with control characters and runs of space turned into one space, clipped to `max` characters. An error when nothing is left. */
function parseText(field: string, raw: string, max: number): Result<BoundedText, BadValue> {
	const cleaned = raw.replace(CONTROL, " ").replace(/\s+/g, " ").trim();

	if (cleaned === "") return bad(field, "is empty");

	// SAFETY: the text was cleaned, is not empty and was clipped to the bound.
	return Result.ok((cleaned.length <= max ? cleaned : `${cleaned.slice(0, max - 1)}…`) as BoundedText);
}

/** Text from the harness itself. It is never empty, so it cannot fail. */
// SAFETY: a dash is a non-empty, short text.
const PLACEHOLDER = "-" as BoundedText;

export const text = (raw: string, max: number = TEXT.note): BoundedText => parseText("text", raw, max).unwrapOr(PLACEHOLDER);
