import type { Hotbar, Hud, Observation, Outcome, ScreenKind, SubtitleRow } from "./public.ts";

/** Why the player was hurt, in the words the game's own damage type gives, grouped: a closed set (the mod's `HurtCause`). */
export const HURT_CAUSES = [
	"melee",
	"projectile",
	"explosion",
	"fall",
	"fire",
	"lava",
	"drowning",
	"starvation",
	"suffocation",
	"thorns",
	"magic",
	"lightning",
	"freezing",
	"void",
	"falling_block",
	"other",
] as const;

export type HurtCause = (typeof HURT_CAUSES)[number];

/** What hurt the player, as far as the frames showed it: its game id, `blocks` its distance in whole blocks when it was within 12, and `side` the third of the screen it was in. */
export type HurtAttacker = { kind: string; blocks?: number; side: "left" | "ahead" | "right" };

export type EventBody =
	| { kind: "chat"; sender: string; own: boolean; text: string }
	| { kind: "server"; text: string }
	| { kind: "whisper"; from: string; to: string; text: string; own: boolean }
	| { kind: "hurt"; cause: HurtCause; amount: number; attacker?: HurtAttacker }
	| { kind: "disconnected"; reason: string; rejoining: boolean }
	| { kind: "reconnected"; attempts: number }
	| { kind: "chat.gap"; lost?: number }
	| { kind: "subtitles.changed"; rows: SubtitleRow[] }
	| { kind: "subtitles.gap"; lost?: number }
	| { kind: "screen.changed"; screen?: { kind: ScreenKind; title?: string; id?: number } }
	| { kind: "hud.changed"; hud?: Hud }
	| { kind: "hotbar.changed"; from?: Hotbar; to?: Hotbar }
	| { kind: "death" }
	| { kind: "control.granted"; execution: string }
	| { kind: "control.lost"; execution: string; reason: "preempted" | "ended" | "paused" }
	| { kind: "note"; execution: string; program?: string; text: string }
	| { kind: "gap"; from: number; to: number };

export type GameEvent = EventBody & { seq: number; time: string };

export type EventsArgs = { cursor: number | null; waitMs?: number };

export type EventsBatch = { cursor: number; events: GameEvent[] };

/** A drop in health between two HUD readings, derived from `hud.changed`: health went `from` one value `to` a lower one. `seq` and `time` are those of the `hud.changed` that showed the drop. */
export type DamageEvent = { kind: "damage"; from: number; to: number; seq: number; time: string };

/** How many of `item` hotbar `slot` (0 to 8) held went `from` one number `to` another, 0 when the item is not there. */
export type HotbarCount = { slot: number; item: string; from: number; to: number };

/**
 * A change in how many of `item` one hotbar `slot` holds between two hotbar readings, derived from `hotbar.changed`: the count went `from` one value `to` another,
 * 0 when the item is not there. A slot whose item changed gives one for the item that left and one for the item that came. `seq` and `time` are those of the `hotbar.changed`.
 */
export type HotbarSlotEvent = { kind: "hotbar.slot" } & HotbarCount & { seq: number; time: string };

/** What `events.on` hands a handler: a journal event, or a `damage` or `hotbar.slot` derived from the journal. */
export type SubscribedEvent = GameEvent | DamageEvent | HotbarSlotEvent;

export type SubscribedKind = SubscribedEvent["kind"];

/** A running `events.on`. `stop()` ends it at once: no handler starts after it. `ended` resolves when it ends: `Ok` once stopped, `Err` on a plumbing error; it rejects with what a handler threw. */
export type Subscription = { stop(): void; readonly ended: Promise<Outcome<void>> };

export type Events = {
	read(args: EventsArgs): Promise<Outcome<EventsBatch>>;
	stream(args?: { cursor?: number }): AsyncGenerator<Outcome<GameEvent>>;
	/** Runs `handler` for each event of the `kinds` that comes after the call, one at a time and in order: each waits for the handler before it to settle. */
	on<K extends SubscribedKind>(kinds: readonly K[], handler: (event: Extract<SubscribedEvent, { kind: K }>) => void | Promise<void>): Subscription;
	/**
	 * An `AbortSignal` that aborts when an event of the `kinds` that matches `predicate` (any, without one) comes after the call, with that event as the signal's `reason`. It stops listening once aborted.
	 * It composes with `AbortSignal.any([...])` and `AbortSignal.timeout(ms)`, and is what a step's `signal` takes. It listens from the call (an event within the first round trip to the broker can be missed) until it aborts:
	 * at most 32 listen at once, and making one more ends the oldest, which then never aborts. If `predicate` throws, the signal aborts with what it threw.
	 */
	signal<K extends SubscribedKind>(kinds: readonly K[], predicate?: (event: Extract<SubscribedEvent, { kind: K }>) => boolean): AbortSignal;
};

export type WaitInput = { kind: "event"; event: GameEvent } | { kind: "observation"; observation: Observation };

export type WaitFor = (predicate: (input: WaitInput) => boolean | Promise<boolean>, options: { timeoutMs: number }) => Promise<Outcome<{ held: boolean }>>;
