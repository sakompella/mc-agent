import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord";
import type { Models } from "@earendil-works/pi-ai";
import { type AgentChange, type Conversation, type Cursor, defineDoc, defineEntry, type EntryId, Harness, type HarnessSettings, type JsonObject, type RegistryReader, type Storage } from "@earendil-works/pi-durable";
import type { Clock } from "../../sandbox/src/bridge/clock.ts";
import type { AgentProfile, AgentSession, ControlState, EventBody, MovementInstruction, SessionEvent, Transition } from "../../sandbox/src/bridge/domain.ts";
import { eventId, instant, type Instant, type SessionId } from "../../sandbox/src/bridge/ids.ts";
import { DEFAULT_REDUCE, initialSession, type ReduceConfig, reduce } from "./reduce.ts";

export const context = BACKGROUND_CONTEXT;

/** The journal: one entry per event, appended in the commit that reduces it. It carries no model message, so the model never reads it as context. */
export const JournalEntry = defineEntry<JsonValue>("lamo.event");

/** The working snapshot. It is rewritten every `snapshotEvery` events, so recovery replays a short tail of the journal. */
type SnapshotState = { session: JsonObject | null; cursor: number; lastEntry: number | null };

export const SnapshotDoc = defineDoc<SnapshotState>({
	kind: "lamo.snapshot",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ session: null, cursor: 0, lastEntry: null }),
});

export type ControllerOptions = {
	storage: Storage;
	clock: Clock;
	models: Models;
	registry: RegistryReader;
	settings?: HarnessSettings;
	/** Used only when the storage holds no session yet. */
	fresh: { id: SessionId; profile: AgentProfile };
	config?: ReduceConfig;
	snapshotEvery?: number;
	onReport?: (error: Error) => void;
	/** The conversation's model and instructions. Used only when the root conversation is created. */
	agent?: AgentChange;
	/** Told of every event once it is durable, with the state it led to. The live run log reads it. */
	onEvent?: (event: SessionEvent, state: AgentSession) => void;
};

const SNAPSHOT_EVERY = 256;

const PAGE = 500;

// SAFETY: a session or an event is plain data, so its JSON round trip is a JsonObject.
const asJson = (value: AgentSession | SessionEvent): JsonObject => JSON.parse(JSON.stringify(value)) as JsonObject;

type Optionally<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;

type StoredSession = Omit<AgentSession, "control" | "inflight" | "failures"> & {
	/** Written by code from before a claim was recorded when made; no longer part of the session. */
	claimCheck?: unknown;
	control: Omit<Optionally<ControlState, "hold" | "pulse" | "actionMode">, "instruction"> & { instruction: Optionally<MovementInstruction, "pendingMindActions" | "pendingReviewDamage"> | null };
	inflight: Optionally<AgentSession["inflight"], "instinct" | "review">;
	failures: Optionally<AgentSession["failures"], "reported">;
};

/**
 * A snapshot from before the hold and pulse slots, the action mode, instinct's request, movement's review, the failure report and the mind's actions and the damage waiting to be
 * told to the controller lacks them; one that holds a claim for a second look loses that field. They read as a careful run with nothing held, nothing reported and nothing waiting.
 */
const sessionOf = (json: JsonObject): AgentSession => {
	// SAFETY: the snapshot is written only from a reduced AgentSession; an older one lacks the fields filled in below.
	const { claimCheck: _gone, ...stored } = JSON.parse(JSON.stringify(json)) as StoredSession;

	const { control, inflight, failures } = stored;

	return {
		...stored,
		control: { ...control, hold: control.hold ?? null, pulse: control.pulse ?? null, actionMode: control.actionMode ?? "careful", instruction: control.instruction === null ? null : { ...control.instruction, pendingMindActions: control.instruction.pendingMindActions ?? [], pendingReviewDamage: control.instruction.pendingReviewDamage ?? null } },
		inflight: { ...inflight, instinct: inflight.instinct ?? null, review: inflight.review ?? null },
		failures: { ...failures, reported: failures.reported ?? false },
	};
};

// SAFETY: the journal entry kind is written only by dispatchFrom, which stores a SessionEvent as its data.
const eventOf = (data: JsonValue | undefined): SessionEvent => data as SessionEvent;

// SAFETY: the id was read from a pi-durable entry and stored verbatim in the snapshot.
const entryIdOf = (id: number): EntryId => id as EntryId;

/**
 * The one durable reducer, and the owner of the pi-durable harness whose root conversation is the agent's long conversation. Every change
 * to the agent's state is an event: it is stamped, reduced and appended to the journal in one commit, and only then does the in-memory
 * session change. Events are serialised, so two callers cannot interleave. A restart loads the snapshot and replays the journal after
 * it, which gives the state of the last committed event.
 */
export class SessionController {
	private queue: Promise<unknown> = Promise.resolve();
	private snapshotCursor: number;

	private constructor(
		readonly harness: Harness,
		readonly root: Conversation,
		private current: AgentSession,
		snapshotCursor: number,
		private readonly options: ControllerOptions,
	) {
		this.snapshotCursor = snapshotCursor;
	}

	static async open(options: ControllerOptions): Promise<SessionController> {
		const harness = await Harness.open(
			options.storage,
			{ models: options.models, registry: options.registry, now: () => options.clock.now(), settings: options.settings, onReport: (error) => options.onReport?.(error instanceof Error ? error : new Error(String(error))) },
			context,
		);

		const root = await harness.root(context, options.agent === undefined ? undefined : { agent: options.agent });
		const snapshot = (await harness.snapshot(SnapshotDoc, root.id, context)) ?? { session: null, cursor: 0, lastEntry: null };
		let state = snapshot.session === null ? initialSession(options.fresh.id, options.fresh.profile) : sessionOf(snapshot.session);
		const config = options.config ?? DEFAULT_REDUCE;

		for (const event of await SessionController.readFrom(root, snapshot.lastEntry)) {
			if (event.id > state.cursor) state = reduce(state, event, config).state;
		}

		return new SessionController(harness, root, state, state.cursor, options);
	}

	private static async readFrom(root: Conversation, after: number | null): Promise<SessionEvent[]> {
		const events: SessionEvent[] = [];
		let cursor: Cursor | undefined;

		do {
			const query = { conversationId: root.id, order: "ascending" as const, minEntryId: after === null ? undefined : entryIdOf(after) };
			const page = await root.commit((tx) => tx.scanEntries(query, PAGE, cursor), context);

			for (const entry of page.items) {
				if (JournalEntry.is(entry)) events.push(eventOf(entry.data));
			}

			cursor = page.next;
		} while (cursor !== undefined);

		return events;
	}

	get state(): AgentSession {
		return this.current;
	}

	/** Every event, oldest first. The replay tests, the packet checks and `recall` read this. */
	async journal(): Promise<SessionEvent[]> {
		await this.queue;

		return SessionController.readFrom(this.root, null);
	}

	/** Stamps, reduces and commits one event. Resolves with the transition once it is durable. */
	async dispatch(body: EventBody): Promise<Transition> {
		return (await this.dispatchFrom(() => body)) ?? { state: this.current, effects: [] };
	}

	/** Like `dispatch`, but the event is made from the state it will be reduced against. `make` returns null to dispatch nothing. */
	dispatchFrom(make: (state: AgentSession, now: Instant) => EventBody | null): Promise<Transition | null> {
		const run = async (): Promise<Transition | null> => {
			const at = instant(this.options.clock.now());
			const body = make(this.current, at);

			if (body === null) return null;
			// SAFETY: a body, an id and a time are a complete SessionEvent; the spread of a union loses the pairing the compiler tracks.
			const event = { ...body, id: eventId(this.current.cursor + 1), at } as SessionEvent;
			const transition = reduce(this.current, event, this.options.config ?? DEFAULT_REDUCE);
			const snapshotDue = event.id - this.snapshotCursor >= (this.options.snapshotEvery ?? SNAPSHOT_EVERY);
			await this.root.commit(async (tx) => {
				const entry = await tx.appendEntry(JournalEntry, this.root.id, { data: asJson(event) });

				if (!snapshotDue) return;
				const doc = await tx.doc(SnapshotDoc, this.root.id);
				doc.session = asJson(transition.state);
				doc.cursor = event.id;
				doc.lastEntry = entry.id;
			}, context);
			this.current = transition.state;

			if (snapshotDue) this.snapshotCursor = event.id;
			this.options.onEvent?.(event, transition.state);

			return transition;
		};

		const result = this.queue.then(run, run);
		this.queue = result.catch(() => undefined);

		return result;
	}

	/** Writes the working snapshot now, so the next start replays nothing. */
	async checkpoint(): Promise<void> {
		await this.queue;

		if (this.current.cursor === this.snapshotCursor) return;
		const state = this.current;
		await this.root.commit(async (tx) => {
			const last = await tx.scanEntries({ conversationId: this.root.id, order: "descending" }, 1);
			const doc = await tx.doc(SnapshotDoc, this.root.id);
			doc.session = asJson(state);
			doc.cursor = state.cursor;
			doc.lastEntry = last.items[0]?.id ?? null;
		}, context);
		this.snapshotCursor = state.cursor;
	}

	async close(): Promise<void> {
		await this.queue;
		await this.harness.close(context);
	}
}
