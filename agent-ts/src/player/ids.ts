/**
 * Opaque ids, bounded text and bounded numbers. Raw strings and numbers become these at the boundary (model replies,
 * operator commands, the bridge). Past it, code holds the branded value and never re-checks it.
 */
declare const tag: unique symbol;
export type Brand<T, Name extends string> = T & { readonly [tag]: Name };

export type Id<Name extends string> = Brand<string, Name>;
export type SessionId = Id<"Session">;
export type ActivityId = Id<"Activity">;
export type GoalId = Id<"Goal">;
export type MessageId = Id<"Message">;
export type CommitmentId = Id<"Commitment">;
export type ActionId = Id<"Action">;
export type ObservationId = Id<"Observation">;
export type DecisionId = Id<"Decision">;
export type MemoryId = Id<"Memory">;
export type DirectiveId = Id<"Directive">;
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

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
export const parseId = <Name extends string>(raw: unknown): Id<Name> | null => (typeof raw === "string" && ID_PATTERN.test(raw) ? (raw as Id<Name>) : null);
/** The harness makes its own ids from a counter in the session state, so replay makes the same ids. */
export const mintId = <Name extends string>(prefix: string, n: number): Id<Name> => `${prefix}${n}` as Id<Name>;

export const instant = (ms: number): Instant => ms as Instant;
export const plus = (at: Instant, ms: number): Instant => (at + ms) as Instant;
export const elapsed = (from: Instant, to: Instant): number => to - from;
export const revision = (n: number): Revision => n as Revision;
export const nextRevision = (r: Revision): Revision => (r + 1) as Revision;
export const eventId = (n: number): EventId => n as EventId;
export const fence = (n: number): ControlFence => n as ControlFence;
export const nextFence = (f: ControlFence): ControlFence => (f + 1) as ControlFence;

/** The limits of text the player or a person wrote. Longer text is clipped, never refused: a long reason is not unsafe. */
export const TEXT = { reason: 200, purpose: 200, note: 300, memory: 300, message: 500, name: 60 } as const;

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this removes
const CONTROL = /[\u0000-\u001f\u007f]+/g;

/** Text with control characters and runs of space turned into one space, clipped to `max` characters. Null when nothing is left. */
export function parseText(raw: unknown, max: number): BoundedText | null {
	if (typeof raw !== "string") return null;
	const text = raw.replace(CONTROL, " ").replace(/\s+/g, " ").trim();
	if (text === "") return null;
	return (text.length <= max ? text : `${text.slice(0, max - 1)}…`) as BoundedText;
}

export const text = (raw: string, max: number = TEXT.note): BoundedText => parseText(raw, max) ?? ("-" as BoundedText);

export const DURATION = { review: { min: 1_000, max: 120_000 }, window: { min: 500, max: 10_000 }, wait: { min: 500, max: 600_000 } } as const;
export type DurationBounds = { readonly min: number; readonly max: number };

export function parseDuration(raw: unknown, bounds: DurationBounds): DurationMs | null {
	return typeof raw === "number" && Number.isInteger(raw) && raw >= bounds.min && raw <= bounds.max ? (raw as DurationMs) : null;
}

export function parseOneOf<const T extends string>(raw: unknown, options: readonly T[]): T | null {
	return typeof raw === "string" && (options as readonly string[]).includes(raw) ? (raw as T) : null;
}

export function parseNumberOneOf<const T extends number>(raw: unknown, options: readonly T[]): T | null {
	return typeof raw === "number" && (options as readonly number[]).includes(raw) ? (raw as T) : null;
}

/** A tagged result, for parsers that must say why they refused. */
export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };
export const ok = <T>(value: T): Parsed<T> => ({ ok: true, value });
export const fail = (error: string): Parsed<never> => ({ ok: false, error });
