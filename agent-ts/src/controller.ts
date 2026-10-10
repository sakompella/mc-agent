import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord";
import type { Models } from "@earendil-works/pi-ai";
import { type AgentChange, type Conversation, type Cursor, defineDoc, defineEntry, type EntryId, type EntryRecord, Harness, type HarnessSettings, type JsonObject, type RegistryReader, type Storage } from "@earendil-works/pi-durable";
import type { Clock } from "./clock.ts";
import type { AgentProfile, AgentSession, EventBody, SessionEvent, Transition } from "./domain.ts";
import { eventId, instant, type Instant, type SessionId } from "./ids.ts";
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
	onReport?: (error: unknown) => void;
	/** The conversation's model and instructions. Used only when the root conversation is created. */
	agent?: AgentChange;
};

const SNAPSHOT_EVERY = 256;

const PAGE = 500;

const asJson = (value: AgentSession | SessionEvent): JsonObject => JSON.parse(JSON.stringify(value)) as JsonObject;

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
			{ models: options.models, registry: options.registry, now: () => options.clock.now(), ...(options.settings === undefined ? {} : { settings: options.settings }), ...(options.onReport === undefined ? {} : { onReport: options.onReport }) },
			context,
		);

		const root = await harness.root(context, options.agent === undefined ? undefined : { agent: options.agent });
		const snapshot = (await harness.snapshot(SnapshotDoc, root.id, context)) ?? { session: null, cursor: 0, lastEntry: null };
		let state = snapshot.session === null ? initialSession(options.fresh.id, options.fresh.profile) : (JSON.parse(JSON.stringify(snapshot.session)) as AgentSession);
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
			const page = await root.commit((tx) => tx.scanEntries({ conversationId: root.id, order: "ascending", ...(after === null ? {} : { minEntryId: after as unknown as EntryId }) }, PAGE, cursor), context);

			for (const entry of page.items as readonly EntryRecord[]) {
				if (JournalEntry.is(entry)) events.push(entry.data as unknown as SessionEvent);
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
			const event = { ...body, id: eventId(this.current.cursor + 1), at } as SessionEvent;
			const transition = reduce(this.current, event, this.options.config ?? DEFAULT_REDUCE);
			const snapshotDue = event.id - this.snapshotCursor >= (this.options.snapshotEvery ?? SNAPSHOT_EVERY);
			await this.root.commit(async (tx) => {
				const entry = await tx.appendEntry(JournalEntry, this.root.id, { data: asJson(event) });

				if (!snapshotDue) return;
				const doc = await tx.doc(SnapshotDoc, this.root.id);
				doc.session = asJson(transition.state);
				doc.cursor = event.id;
				doc.lastEntry = entry.id as unknown as number;
			}, context);
			this.current = transition.state;

			if (snapshotDue) this.snapshotCursor = event.id;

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
			doc.lastEntry = (last.items[0]?.id as unknown as number | undefined) ?? null;
		}, context);
		this.snapshotCursor = state.cursor;
	}

	async close(): Promise<void> {
		await this.queue;
		await this.harness.close(context);
	}
}
