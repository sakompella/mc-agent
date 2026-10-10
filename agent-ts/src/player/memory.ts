import type { ActivityId, MemoryId, Revision } from "./ids.ts";
import { mintId, nextRevision, revision } from "./ids.ts";
import type { Invalidation, MemoryEntry, MemoryPatch, MemoryState } from "./domain.ts";

/** A rough token count: four characters a token. The request log has the real count; this keeps a packet under its budget. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

export const MEMORY_MAX_ENTRIES = 256;

export const emptyMemory = (): MemoryState => ({ revision: revision(0), counter: 0, entries: {} });

const numberOf = (id: MemoryId): number => Number(id.slice(1));

export type PatchResult =
	| { kind: "committed"; memory: MemoryState; added: readonly MemoryId[] }
	| { kind: "conflict"; current: Revision }
	| { kind: "unknown-id"; id: MemoryId };

/**
 * Applies a patch only if `expected` is the current revision, so a slow summary cannot overwrite what changed while it ran.
 * Superseded entries stay until the bound forces them out. The result never has more than MEMORY_MAX_ENTRIES entries.
 */
export function applyPatch(memory: MemoryState, expected: Revision, patch: MemoryPatch, observedAtUtc: string): PatchResult {
	if (memory.revision !== expected) return { kind: "conflict", current: memory.revision };
	for (const { id } of patch.supersede) if (memory.entries[id] === undefined) return { kind: "unknown-id", id };
	const entries: Record<MemoryId, MemoryEntry> = { ...memory.entries };
	for (const { id } of patch.supersede) entries[id] = { ...entries[id]!, status: "superseded" };
	let counter = memory.counter;
	const added: MemoryId[] = [];
	for (const draft of patch.add) {
		counter += 1;
		const id = mintId<"Memory">("m", counter);
		added.push(id);
		entries[id] = { id, kind: draft.kind, text: draft.text, evidence: draft.evidence, status: "current", activity: draft.activity, observedAtUtc, invalidatedBy: draft.invalidatedBy };
	}
	return { kind: "committed", memory: { revision: nextRevision(memory.revision), counter, entries: bounded(entries) }, added };
}

/** Drops entries beyond the bound: superseded first, then the oldest uncertain, then the oldest experiences, then the oldest of the rest. */
function bounded(entries: Record<MemoryId, MemoryEntry>): Record<MemoryId, MemoryEntry> {
	const all = Object.values(entries);
	let excess = all.length - MEMORY_MAX_ENTRIES;
	if (excess <= 0) return entries;
	const rank = (e: MemoryEntry): number => (e.status === "superseded" ? 0 : e.status === "uncertain" ? 1 : e.kind === "experience" ? 2 : 3);
	const order = [...all].sort((a, b) => rank(a) - rank(b) || numberOf(a.id) - numberOf(b.id));
	const kept = { ...entries };
	for (const entry of order) {
		if (excess-- <= 0) break;
		delete kept[entry.id];
	}
	return kept;
}

/** A claim that a visible event overturns becomes uncertain, with its evidence kept: "I left wood in that chest" stays, "wood is in the chest" does not. */
export function invalidate(memory: MemoryState, why: Invalidation): MemoryState {
	const touched = Object.values(memory.entries).filter((e) => e.status === "current" && e.invalidatedBy.includes(why));
	if (touched.length === 0) return memory;
	const entries = { ...memory.entries };
	for (const e of touched) entries[e.id] = { ...e, status: "uncertain" };
	return { ...memory, revision: nextRevision(memory.revision), entries };
}

export type MemoryQuery = { activity: ActivityId | null; text: string; recalled: readonly MemoryId[]; budgetTokens: number };
export type MemoryPacket = { entries: readonly MemoryEntry[]; tokens: number; omitted: number };

const words = (text: string): Set<string> => new Set(text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);
const KIND_WEIGHT = { landmark: 1.5, belief: 1, routine: 1, experience: 0.5 } as const;
const STATUS_WEIGHT = { current: 1, uncertain: 0.2, superseded: 0 } as const;

export const renderMemory = (e: MemoryEntry): string => `${e.status === "uncertain" ? "(uncertain) " : ""}${e.text}`;
const costOf = (e: MemoryEntry): number => estimateTokens(renderMemory(e)) + 4;

/** The memories for one packet: recalled ones first, then the best matches, until the token budget is full. Superseded entries are never offered. */
export function select(memory: MemoryState, query: MemoryQuery): MemoryPacket {
	const wanted = words(query.text);
	const live = Object.values(memory.entries).filter((e) => e.status !== "superseded");
	const score = (e: MemoryEntry): number => {
		let overlap = 0;
		for (const w of words(e.text)) if (wanted.has(w)) overlap += 1;
		const recency = memory.counter === 0 ? 0 : numberOf(e.id) / memory.counter;
		return 3 * overlap + KIND_WEIGHT[e.kind] + STATUS_WEIGHT[e.status] + recency + (query.activity !== null && e.activity === query.activity ? 2 : 0);
	};
	const recalled = new Set<MemoryId>(query.recalled);
	const ranked = [...live].sort((a, b) => Number(recalled.has(b.id)) - Number(recalled.has(a.id)) || score(b) - score(a) || numberOf(b.id) - numberOf(a.id));
	const chosen: MemoryEntry[] = [];
	let tokens = 0;
	for (const entry of ranked) {
		const cost = costOf(entry);
		if (tokens + cost > query.budgetTokens) continue;
		chosen.push(entry);
		tokens += cost;
	}
	return { entries: chosen, tokens, omitted: live.length - chosen.length };
}

/** The read and write contract of the design's `MemoryStore`, over the session's own memory state. */
export interface MemoryStore {
	select(query: MemoryQuery): MemoryPacket;
	/** A patch is an event in the session: the reducer commits it against the revision it was written under. */
	propose(args: { expectedRevision: Revision; patch: MemoryPatch }): Promise<"committed" | "conflict">;
}
