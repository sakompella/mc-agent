import type { Context } from "@earendil-works/chord";
import type { Message } from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { StringEnum } from "@earendil-works/pi-ai/utils/typebox-helpers";
import type { ContextEdit, ContextView, Conversation, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { Result } from "better-result";
import { messageText } from "./records.ts";
import { type Static, Type } from "typebox";

/** The share of the context an accepted edit takes away, at least. */
export const MIN_SHRINK = 0.4;

/** The kind of the entry an accepted edit writes into the conversation: no messages of its own, its `edits` replacing or omitting older entries in what the model is sent. */
export const COMPACT_ENTRY = "lamo.compact";

/**
 * One line of the index: an entry the model is sent something of, with the entries after it it is sent nothing of (squished away
 * by an earlier edit, or never sent, such as an edit's own entry), up to `last`. `messages` are what the model is sent of it now.
 */
export type Item = {
	readonly id: EntryId;
	readonly last: EntryId;
	readonly entry: EntryRecord;
	readonly messages: readonly Message[];
	readonly tokens: number;
	readonly edited: boolean;
};

/**
 * The conversation as the compact tool sees it: its items in order, where the recent part starts among them, the context's size, and the run's first message,
 * which states the objective and no edit may change, while no summary has replaced it (null after one).
 */
export type Index = { readonly items: readonly Item[]; readonly recent: number; readonly tokens: number; readonly first: EntryId | null };

/** The edits of one `edit` call: tool results trimmed to a note, and ranges of entries squished into a rewrite. */
export type Edits = { readonly trim: readonly { id: number; note: string }[]; readonly squish: readonly { from: number; to: number; rewrite: string }[] };

/** An accepted edit: the pi-durable context edits it writes, and the context's estimated size before and after. */
export type Plan = { readonly edits: readonly ContextEdit[]; readonly before: number; readonly after: number };

const tokensOf = (messages: readonly Message[]): number => messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);

/**
 * `view`'s items, sized as `sent` gives the model their messages, and the first of the recent part: the newest items whose tokens reach
 * `keepRecentTokens`, from the call of the first result in them.
 */
export const indexOf = (view: ContextView, keepRecentTokens: number, sent: (messages: readonly Message[]) => readonly Message[] = (messages) => messages): Index => {
	const edited = new Set(view.entries.flatMap((entry) => (entry.edits ?? []).map((edit) => edit.target)));
	const shown = sent(view.contributions.flat());
	let next = 0;

	const items = view.entries.reduce<Item[]>((list, entry, index) => {
		const messages = view.contributions[index] ?? [];
		const previous = list.at(-1);
		const tokens = tokensOf(shown.slice(next, (next += messages.length)));

		if (messages.length > 0) return [...list, { id: entry.id, last: entry.id, entry, messages, tokens, edited: edited.has(entry.id) }];

		if (previous !== undefined) list[list.length - 1] = { ...previous, last: entry.id };

		return list;
	}, []);

	let recent = items.length;
	let kept = 0;

	while (recent > 0 && kept < keepRecentTokens) {
		recent -= 1;
		kept += items[recent]?.tokens ?? 0;
	}

	while (recent > 0 && items[recent]?.messages[0]?.role === "toolResult") recent -= 1;
	const first = view.head === undefined ? items.find((item) => !isSystem(item)) : undefined;

	return { items, recent, tokens: items.reduce((sum, item) => sum + item.tokens, 0), first: first?.messages[0]?.role === "user" ? first.id : null };
};

const isSystem = (item: Item): boolean => item.messages.every((message) => message.role === "system");

/** Whether no edit changes `item`: a system prompt entry, or the run's first message. */
const isKept = (index: Index, item: Item): boolean => isSystem(item) || item.id === index.first;

const callsOf = (item: Item): string[] => item.messages.flatMap((message) => (message.role === "assistant" ? message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])) : []));

const resultsOf = (item: Item): string[] => item.messages.flatMap((message) => (message.role === "toolResult" ? [message.toolCallId] : []));

const count = (n: number): string => n.toLocaleString("en-US");

/** A pointer to the originals, at the head of what an edit puts in their place. */
const pointer = (verb: string, from: EntryId, to: EntryId): string =>
	from === to ? `[${verb} by compact; compact read ${from} shows the original]` : `[entries ${from}-${to} ${verb} by compact; compact read ${from} to ${to} shows the originals]`;

/**
 * The context edits of `edits` over `index`, or why they are refused: every id must name an older item, outside the recent part; a trim
 * must name a tool result; a squish's range must keep each tool call with its result; no item may be in two edits; and the context
 * must shrink by `MIN_SHRINK` at least. A squish keeps the system prompt entries and the run's first message in its range and puts its rewrite, as a user message,
 * in place of the range's first other entry.
 */
export const lint = (index: Index, edits: Edits): Result<Plan, string[]> => {
	const { items, recent } = index;
	const position = new Map(items.map((item, at) => [Number(item.id), at]));
	const callAt = new Map(items.flatMap((item, at) => callsOf(item).map((call) => [call, at] as const)));
	const resultAt = new Map(items.flatMap((item, at) => resultsOf(item).map((call) => [call, at] as const)));
	const recentFrom = items[recent]?.id;
	const problems: string[] = [];
	const claimed = new Map<number, string>();
	const planned: ContextEdit[] = [];
	let removed = 0;
	let added = 0;

	const older = (what: string, id: number): number | undefined => {
		const at = position.get(id);

		if (at === undefined) problems.push(`${what}: no entry ${id} in the index`);
		else if (at >= recent) problems.push(`${what}: entry ${id} is in the recent part, from entry ${recentFrom} on, which stays as it is`);
		else return at;

		return undefined;
	};

	const claim = (what: string, at: number): void => {
		const earlier = claimed.get(at);

		if (earlier !== undefined) problems.push(`${what}: entry ${items[at]?.id} is in ${earlier} too`);
		claimed.set(at, what);
	};

	for (const { id, note } of edits.trim) {
		const what = `trim ${id}`;
		const at = older(what, id);
		const item = at === undefined ? undefined : items[at];
		const [result] = item?.messages ?? [];

		if (at === undefined || item === undefined || result === undefined) continue;

		if (result.role !== "toolResult") {
			problems.push(`${what}: entry ${id} is not a tool result`);
			continue;
		}

		claim(what, at);
		const trimmed: Message = { ...result, content: [{ type: "text", text: `${pointer("trimmed", item.id, item.id)} ${note}` }] };

		planned.push({ target: item.id, action: "replace", messages: [trimmed] });
		removed += item.tokens;
		added += estimateMessageTokens(trimmed);
	}

	for (const { from, to, rewrite } of edits.squish) {
		const what = `squish ${from} to ${to}`;
		const first = older(what, from);
		const last = older(what, to);

		if (first === undefined || last === undefined) continue;

		if (first > last) {
			problems.push(`${what}: ${from} comes after ${to}`);
			continue;
		}

		const range = items.flatMap((item, at) => (at >= first && at <= last && !isKept(index, item) ? [{ item, at }] : []));
		const inRange = (at: number | undefined): boolean => at !== undefined && at >= first && at <= last;

		const where = (at: number | undefined): string => (at === undefined ? "no entry yet" : `entry ${items[at]?.id}${at >= recent ? ", in the recent part" : ""}`);

		const split = range.flatMap(({ item }) => [
			...callsOf(item).flatMap((call) => (inRange(resultAt.get(call)) ? [] : [`a call in entry ${item.id} has its result in ${where(resultAt.get(call))}, outside the range`])),
			...resultsOf(item).flatMap((call) => (callAt.has(call) && !inRange(callAt.get(call)) ? [`the result in entry ${item.id} answers a call in ${where(callAt.get(call))}, outside the range`] : [])),
		]);

		if (split.length > 0) {
			problems.push(`${what}: ${split.join("; ")}`);
			continue;
		}

		const [head, ...rest] = range.map(({ item }) => item);

		if (head === undefined) continue;

		for (const { at } of range) claim(what, at);

		const squished: Message = {
			role: "user",
			content: [{ type: "text", text: `${pointer("squished", items[first]?.id ?? head.id, items[last]?.last ?? head.last)}\n${rewrite}` }],
			timestamp: head.messages[0]?.timestamp ?? 0,
		};

		planned.push({ target: head.id, action: "replace", messages: [squished] }, ...rest.map((item): ContextEdit => ({ target: item.id, action: "omit" })));
		removed += head.tokens + rest.reduce((sum, item) => sum + item.tokens, 0);
		added += estimateMessageTokens(squished);
	}

	const before = index.tokens;
	const after = before - removed + added;
	const limit = Math.floor(before * (1 - MIN_SHRINK));

	if (problems.length === 0 && after > limit)
		problems.push(
			`the edits take the context from ${count(before)} to ${count(after)} tokens, ${Math.round((100 * (before - after)) / before)}% less; it must shrink by ${100 * MIN_SHRINK}% at least, to ${count(limit)} tokens or less`,
		);

	return problems.length > 0 ? Result.err(problems) : Result.ok({ edits: planned, before, after });
};

const GIST_CHARS = 80;

const firstLine = (text: string): string => {
	const line =
		text
			.split("\n")
			.find((part) => part.trim().length > 0)
			?.trim() ?? "";

	return line.length <= GIST_CHARS ? line : `${line.slice(0, GIST_CHARS - 1)}…`;
};

/** A user, system or tool-result message's text, or `[image]` for one of images only. */
const textOf = (content: Exclude<Message, { role: "assistant" }>["content"]): string => messageText(content) || "[image]";

/** What the index says an item is. */
const kindOf = (item: Item): string => {
	const [message] = item.messages;

	if (message === undefined || message.role === "system") return "system";

	if (message.role === "toolResult") return `${item.edited ? "trimmed" : "result"} ${message.toolName}`;

	if (message.role === "assistant") return "assistant";

	return item.edited ? "squished" : item.entry.kind === "pi.compaction" ? "summary" : "user";
};

/** The diagnostics block pi-durable ends a tool result's text with. */
const DIAGNOSTICS = /<harness>[\s\S]*?<\/harness>/g;

/** An item's one line of gist; a tool result's starts with the call it answers, from `calls` by call id. */
const gistOf = (item: Item, calls: ReadonlyMap<string, string>): string =>
	firstLine(
		item.messages
			.map((message) => {
				if (message.role === "system") return "system prompt and tools";

				if (message.role === "toolResult") return `${calls.get(message.toolCallId) ?? message.toolName} → ${textOf(message.content).replace(DIAGNOSTICS, "").trim() || "[image]"}`;

				if (message.role === "user") return textOf(message.content);
				const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));

				return [...text, ...message.content.flatMap((block) => (block.type === "toolCall" ? [`→ ${block.name} ${JSON.stringify(block.arguments)}`] : []))].join(" ");
			})
			.join(" "),
	);

/** The index's text: the context's size and the recent part, then the older items, tool results first and biggest first, then the others in order. */
export const indexText = (index: Index): string => {
	const older = index.items.slice(0, index.recent).filter((item) => !isKept(index, item));
	const recentTokens = index.items.slice(index.recent).reduce((sum, item) => sum + item.tokens, 0);
	const results = older.filter((item) => item.messages[0]?.role === "toolResult").toSorted((a, b) => b.tokens - a.tokens);
	const others = older.filter((item) => item.messages[0]?.role !== "toolResult");
	const recentFrom = index.items[index.recent]?.id;

	const calls = new Map(
		index.items.flatMap((item) =>
			item.messages.flatMap((message) =>
				message.role === "assistant" ? message.content.flatMap((block) => (block.type === "toolCall" ? [[block.id, `${block.name} ${JSON.stringify(block.arguments)}`] as const] : [])) : [],
			),
		),
	);

	const line = (item: Item): string => `${item.id}\t${kindOf(item)}\t${count(item.tokens)}\t${gistOf(item, calls)}`;

	return [
		`The context is about ${count(index.tokens)} tokens. The recent part, ${recentFrom === undefined ? "empty" : `entries ${recentFrom} on`}, ${count(recentTokens)} tokens, stays as it is. An edit must bring the context to ${count(Math.floor(index.tokens * (1 - MIN_SHRINK)))} tokens or less.`,
		`Tool results, biggest first (id, kind, tokens, gist):\n${results.map(line).join("\n") || "none"}`,
		`Other older entries, oldest first:\n${others.map(line).join("\n") || "none"}`,
	].join("\n\n");
};

const READ_ENTRIES = 200;

const originalText = (entry: EntryRecord): string =>
	(entry.model ?? [])
		.map((message) => {
			if (message.role === "system") return "[system prompt and tools]";

			if (message.role === "user") return textOf(message.content);

			if (message.role === "toolResult") return `[result ${message.toolName}${message.isError ? ", error" : ""}] ${textOf(message.content)}`;

			return message.content.flatMap((block) => (block.type === "text" ? [block.text] : block.type === "toolCall" ? [`[call ${block.name}] ${JSON.stringify(block.arguments)}`] : [])).join("\n");
		})
		.join("\n");

export const CompactArgs = Type.Object({
	action: StringEnum(["list", "read", "edit"] as const, { description: "list: the index of older entries; read: the originals of entries from..to; edit: apply trim and squish" }),
	from: Type.Optional(Type.Integer({ description: "read: the first entry id" })),
	to: Type.Optional(Type.Integer({ description: "read: the last entry id, from when left out" })),
	trim: Type.Optional(Type.Array(Type.Object({ id: Type.Integer(), note: Type.String({ minLength: 1 }) }), { description: "edit: tool results to replace with a short note" })),
	squish: Type.Optional(
		Type.Array(Type.Object({ from: Type.Integer(), to: Type.Integer(), rewrite: Type.String({ minLength: 1 }) }), {
			description: "edit: ranges of entries, from..to inclusive, to replace with a rewrite",
		}),
	),
});

export type CompactArgs = Static<typeof CompactArgs>;

export const compactDescription = (keepRecentTokens: number): string =>
	`Compacts the conversation you are sent; the stored conversation keeps every original. \`list\` gives an index of the older entries: tool results first, biggest first, then the others in order, each with its id, kind, size in tokens and a one-line gist. \`edit\` changes what you are sent of older entries from the next request on: each \`trim\` replaces a tool result with a short note, each \`squish\` replaces the entries from one id to another with a rewrite you write. An edit must shrink the context by ${100 * MIN_SHRINK}% at least, leave the recent part (the newest ${count(keepRecentTokens)} tokens) as it is, and keep each tool call with its result; one that does not is refused with the reasons, and nothing changes. A trimmed or squished entry starts with the ids of its originals; \`read\` shows the originals of the entries from \`from\` to \`to\`.`;

/** What a call of the compact tool answers. */
export type CompactDone = { text: string; ok: boolean; attrs: Record<string, number | string | boolean> };

/** The conversation the compact tool edits, its recent part's size, how its messages are sent, and what to tell of an accepted edit. */
export type CompactTarget = {
	readonly conversation: Pick<Conversation, "context" | "entries" | "submit">;
	readonly keepRecentTokens: number;
	/** What the model is sent of the conversation's messages, which the index sizes. */
	readonly sent: (messages: readonly Message[]) => readonly Message[];
	readonly compacted: () => void;
};

/**
 * A call of the compact tool. An accepted edit goes in as a write of a `COMPACT_ENTRY` entry, which pi-durable places at the next boundary,
 * so the next request is sent the edited context.
 */
export const compact = async (args: CompactArgs, { conversation, keepRecentTokens, sent, compacted }: CompactTarget, callId: string, context: Context): Promise<CompactDone> => {
	if (args.action === "read") {
		if (args.from === undefined) return { text: "read needs from", ok: false, attrs: { action: "read" } };
		// SAFETY: an entry id is a number at run time; pi-durable's brand on it is erased (`idFromNumber`), and an id that names no entry reads none.
		const range = { minEntryId: args.from as EntryId, maxEntryId: (args.to ?? args.from) as EntryId };
		const page = await conversation.entries({ ...range, order: "ascending" }, READ_ENTRIES, undefined, context);
		const shown = page.items.filter((entry) => (entry.model ?? []).length > 0);

		return { text: shown.map((entry) => `Entry ${entry.id}:\n${originalText(entry)}`).join("\n\n") || "no entries there", ok: true, attrs: { action: "read", entries: shown.length } };
	}

	const index = indexOf(await conversation.context(context), keepRecentTokens, sent);

	if (args.action === "list") return { text: indexText(index), ok: true, attrs: { action: "list", tokens: index.tokens } };
	const linted = lint(index, { trim: args.trim ?? [], squish: args.squish ?? [] });

	if (linted.isErr()) return { text: `Refused, nothing changed:\n${linted.error.map((problem) => `- ${problem}`).join("\n")}`, ok: false, attrs: { action: "edit", accepted: false } };
	const { edits, before, after } = linted.value;

	await conversation.submit({ type: "write", requestId: `compact-${callId}`, entry: { kind: COMPACT_ENTRY, edits, data: { before, after } } }, context);
	compacted();

	return {
		text: `Done: from the next request on, the context is about ${count(after)} tokens instead of ${count(before)}.`,
		ok: true,
		attrs: { action: "edit", accepted: true, before, after, trims: args.trim?.length ?? 0, squishes: args.squish?.length ?? 0 },
	};
};

/** The message that asks the model to compact, at `tokens` of context. */
export const nudgeText = (tokens: number): string => `Context is ${count(tokens)} tokens; compact it with the compact tool.`;

/** When to ask the model to compact: `due` at the first response above `startTokens` of context, and again only after the context was `compacted`. */
export type Nudges = { due(tokens: number): boolean; compacted(): void };

export const openNudges = (startTokens: number): Nudges => {
	let armed = true;

	return {
		due: (tokens) => {
			if (!armed || tokens <= startTokens) return false;
			armed = false;

			return true;
		},
		compacted: () => {
			armed = true;
		},
	};
};
