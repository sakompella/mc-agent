import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AssistantMessage, createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type Message, type TranscriptContext } from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { type ContextEdit, type ContextView, type ConversationId, type EntryId, type EntryRecord, type JsonObject, MemoryStorage } from "@earendil-works/pi-durable";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { type Edits, type Index, indexOf, lint, MIN_SHRINK } from "../src/compact-tool.ts";
import { IMAGE_WINDOW } from "../src/image-window.ts";
import { openMainLoop } from "../src/main-loop.ts";
import { messageText } from "../src/records.ts";
import { TOOL_NAMES } from "../src/tool-names.ts";
import { hostEnv, readTrace, SIM_SET, simRuntime, testerSays, untimed } from "./support.ts";

// SAFETY: ids are numbers at run time; pi-durable's brands on them are erased.
const CONVERSATION = 1 as ConversationId;

/**
 * A conversation as pi-durable stores it: the run's first event, the system prompt, then turns, each maybe opened by an event, of an
 * assistant message whose tool calls' results follow it, with results of any size.
 */
const stored = gs.composite((tc): EntryRecord[] => {
	const entries: EntryRecord[] = [];
	let call = 0;
	let clock = Date.UTC(2026, 9, 29, 12);

	const add = (kind: string, message: Message): void => {
		// SAFETY: as above; the ids count up from 1, as a conversation's entries do.
		entries.push({ id: (entries.length + 1) as EntryId, conversationId: CONVERSATION, kind, model: [message] });
	};

	add("pi.user", { role: "user", content: "The run has started.", timestamp: (clock += 1000) });
	add("pi.system", { role: "system", content: "You play.", timestamp: (clock += 1000) });

	for (let turn = tc.draw(gs.integers({ minValue: 1, maxValue: 30 })); turn > 0; turn--) {
		if (tc.draw(gs.booleans())) add("pi.user", { role: "user", content: `event ${"e".repeat(tc.draw(gs.integers({ minValue: 0, maxValue: 400 })))}`, timestamp: (clock += 1000) });
		const calls = Array.from({ length: tc.draw(gs.integers({ minValue: 0, maxValue: 3 })) }, () => `call-${++call}`);

		add("pi.assistant", { ...fauxAssistantMessage([fauxText("thinking aloud"), ...calls.map((id) => ({ ...fauxToolCall("bash", { command: "ls" }), id }))]), timestamp: (clock += 1000) });

		for (const id of calls)
			add("pi.tool-result", {
				role: "toolResult",
				toolCallId: id,
				toolName: "bash",
				content: [{ type: "text", text: `out ${"o".repeat(tc.draw(gs.integers({ minValue: 0, maxValue: 6000 })))}` }],
				isError: false,
				timestamp: (clock += 1000),
			});
	}

	return entries;
});

const viewOf = (entries: readonly EntryRecord[]): ContextView => ({
	head: undefined,
	entries,
	contributions: entries.map((entry) => entry.model ?? []),
	messages: entries.flatMap((entry) => entry.model ?? []),
});

/** Each entry's messages once `edits` replace or omit them, as pi-durable derives a context. */
const applied = (view: ContextView, edits: readonly ContextEdit[]): (readonly Message[])[] => {
	const byTarget = new Map(edits.map((edit) => [edit.target, edit]));

	return view.entries.map((entry, index) => {
		const edit = byTarget.get(entry.id);

		return edit === undefined ? (view.contributions[index] ?? []) : edit.action === "omit" ? [] : edit.messages;
	});
};

/** Whether every tool call is answered before the next assistant message, and every result answers a call of the assistant message before it. */
const pairsIntact = (messages: readonly Message[]): boolean => {
	let open = new Set<string>();

	for (const message of messages) {
		if (message.role === "assistant") {
			if (open.size > 0) return false;
			open = new Set(message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])));
		} else if (message.role === "toolResult" && !open.delete(message.toolCallId)) return false;
	}

	return open.size === 0;
};

const tokens = (messages: readonly Message[]): number => messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);

/**
 * Edits over `index`: trims of older tool results, squishes of whole turns, from a user or assistant entry to the entry before a later one,
 * and now and then an id drawn from anywhere in it or a little past it, with notes and rewrites mostly short and sometimes long.
 */
const editsFor = (index: Index) =>
	gs.composite((tc): Edits => {
		const older = index.items.slice(0, index.recent);
		const results = older.filter((item) => item.messages[0]?.role === "toolResult").map((item) => Number(item.id));
		const starts = older.flatMap((item, at) => (item.messages[0]?.role === "user" || item.messages[0]?.role === "assistant" ? [at] : []));
		const anyId = () => tc.draw(gs.integers({ minValue: 1, maxValue: Number(index.items.at(-1)?.id ?? 0) + 2 }));
		const sometimes = () => tc.draw(gs.integers({ minValue: 0, maxValue: 4 })) === 0;
		const text = () => "w".repeat(tc.draw(gs.booleans()) ? tc.draw(gs.integers({ minValue: 1, maxValue: 40 })) : tc.draw(gs.integers({ minValue: 1, maxValue: 3000 })));

		const turns = () => {
			const from = tc.draw(gs.sampledFrom(starts));
			const end = [...starts.filter((at) => at > from), index.recent][tc.draw(gs.integers({ minValue: 0, maxValue: 2 }))] ?? index.recent;

			return { from: sometimes() ? anyId() : Number(older[from]?.id), to: sometimes() ? anyId() : Number(older[end - 1]?.id), rewrite: text() };
		};

		return {
			trim: [...results.filter(() => tc.draw(gs.booleans())), ...(sometimes() ? [anyId()] : [])].map((id) => ({ id, note: text() })),
			squish: starts.length === 0 ? [] : Array.from({ length: tc.draw(gs.integers({ minValue: 0, maxValue: 2 })) }, turns),
		};
	});

test("property: an accepted edit never touches the recent part, the system prompt or the run's first message, keeps each tool call with its result, and shrinks the context by the share at least, as its plan says", () => {
	hegel.test(
		(tc) => {
			const entries = tc.draw(stored);
			const view = viewOf(entries);
			const keep = tc.draw(gs.integers({ minValue: 0, maxValue: 4000 }));
			const index = indexOf(view, keep);
			const edits = tc.draw(editsFor(index));
			const recentFrom = Number(index.items[index.recent]?.id ?? Number.POSITIVE_INFINITY);
			const touchesRecent = [...edits.trim.map(({ id }) => id), ...edits.squish.flatMap(({ from, to }) => [from, to])].some((id) => id >= recentFrom);
			const linted = lint(index, edits);

			if (touchesRecent) expect(linted.isErr()).toBe(true);

			if (linted.isErr()) {
				expect(linted.error.length).toBeGreaterThan(0);

				return;
			}

			const { edits: planned, before, after } = linted.value;
			const result = applied(view, planned);

			expect(planned.every((edit) => Number(edit.target) < recentFrom)).toBe(true);
			expect(result[0]).toEqual(view.contributions[0]);
			expect(result.slice(recentFrom - 1)).toEqual(view.contributions.slice(recentFrom - 1));
			expect(result.flat().filter((message) => message.role === "system")).toEqual(view.messages.filter((message) => message.role === "system"));
			expect(pairsIntact(result.flat())).toBe(true);
			expect(before).toBe(tokens(view.messages));
			expect(after).toBe(tokens(result.flat()));
			expect(after).toBeLessThanOrEqual(before * (1 - MIN_SHRINK));
		},
		{ testCases: 500 },
	);
});

test("property: trimming every older tool result is refused only for the shrink bound, and an accepted trim leaves every message in its place, each result answering its call", () => {
	hegel.test((tc) => {
		const view = viewOf(tc.draw(stored));
		const index = indexOf(view, tc.draw(gs.integers({ minValue: 0, maxValue: 4000 })));
		const results = index.items.slice(0, index.recent).filter((item) => item.messages[0]?.role === "toolResult");
		const linted = lint(index, { trim: results.map((item) => ({ id: Number(item.id), note: "n" })), squish: [] });
		const callOrder = (messages: readonly Message[]) => messages.map((message) => (message.role === "toolResult" ? message.toolCallId : message.role));

		if (linted.isErr()) expect(linted.error).toHaveLength(1);
		else expect(callOrder(applied(view, linted.value.edits).flat())).toEqual(callOrder(view.messages));
	});
});

const MODEL = { provider: "faux-compact", modelId: "faux" } as const;

const ABOUT = { harness: "programming-agent", objective: "walk", set: SIM_SET, mainModel: "main", timeCapS: 60, tools: { available: TOOL_NAMES, disabled: [] }, imageWindow: IMAGE_WINDOW } as const;

const OBJECTIVE = "Make an iron sword.";

const lastText = (context: TranscriptContext): string => {
	const last = context.messages.at(-1);

	return last === undefined || last.role === "assistant" || last.role === "system" ? "" : untimed(messageText(last.content));
};

const lastTool = (context: TranscriptContext): string | null => {
	const last = context.messages.at(-1);

	return last?.role === "toolResult" ? last.toolName : null;
};

const calling = (name: string, args: JsonObject): AssistantMessage => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

const until = async (done: () => boolean, ms = 20_000): Promise<void> => {
	const end = performance.now() + ms;

	while (!done() && performance.now() < end) await Bun.sleep(20);
};

/** A main loop whose compaction is `shelley`, on the faux model `respond` answers, in a sim runtime. */
const shelleyLoop = async (
	respond: (context: TranscriptContext) => AssistantMessage,
	contextWindow: number,
	compaction: { background_start_tokens: number; keep_recent_tokens: number; reserve_tokens: number },
) => {
	const t = await simRuntime({ about: { ...ABOUT, compaction: { ...compaction, prompt: "shelley" } } });
	const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId, contextWindow, maxTokens: 1_000 }] });
	const models = createModels();

	const answer = (context: TranscriptContext): AssistantMessage => {
		faux.appendResponses([answer]);

		return respond(context);
	};

	faux.setResponses([answer]);
	models.setProvider(faux.provider);

	const loop = await openMainLoop({
		playedMs: () => 0,
		segmentPlayedMs: () => 0,
		leftMs: () => 0,
		player: null,
		objective: OBJECTIVE,
		runtime: t.runtime,
		storage: new MemoryStorage(),
		models,
		model: MODEL,
		alias: "main",
		instructions: "You play.",
		compaction: { ...compaction, prompt: "shelley" },
		startEnv: () => hostEnv(t.runtime.layout.workspace),
		disabled: [],
	});

	return { t, loop };
};

const Tokens = Type.Object({ input: Type.Number(), output: Type.Number(), cacheRead: Type.Number(), cacheWrite: Type.Number() });

const NUDGE = /^Context is [\d,]+ tokens; compact it with the compact tool\.$/;

test("a model that compacts on the nudge lists the older entries, has one edit refused, trims the older tool results, and is sent them trimmed while the stored conversation keeps them", async () => {
	const requests: TranscriptContext[] = [];
	let walked = 0;
	let index = "";

	const respond = (context: TranscriptContext): AssistantMessage => {
		requests.push(structuredClone(context));
		const text = lastText(context);
		const walk = /^Chat from tester: walk (\d+)$/.exec(text);

		if (walk !== null) return calling("read", { path: `big-${walk[1]}.txt` });

		if (NUDGE.test(text)) return calling("compact", { action: "list" });

		if (lastTool(context) === "read") walked += 1;

		if (lastTool(context) !== "compact") return fauxAssistantMessage(fauxText("ok"));

		if (text.startsWith("The context is about")) {
			index = text;

			return calling("compact", { action: "edit", trim: [{ id: 1_000_000, note: "gone" }] });
		}

		const results = [...index.matchAll(/^(\d+)\tresult read\t/gm)].map((match) => Number(match[1]));

		if (text.startsWith("Refused") && text.includes("no entry 1000000")) return calling("compact", { action: "edit", trim: results.map((id) => ({ id, note: "a walk's file" })) });

		if (text.startsWith("Done")) return calling("compact", { action: "read", from: results[0] ?? 0 });

		return fauxAssistantMessage(fauxText("ok"));
	};

	const { t, loop } = await shelleyLoop(respond, 100_000, { background_start_tokens: 8_000, keep_recent_tokens: 300, reserve_tokens: 1_000 });

	try {
		for (let walk = 0; walk < 12; walk++) writeFileSync(join(t.runtime.layout.workspace, `big-${walk}.txt`), `ORIGINAL-${walk} ${"stone ".repeat(700)}\n`);
		const nudged = () => requests.some((context) => NUDGE.test(lastText(context)));

		for (let walk = 0; walk < 12 && !nudged(); walk++) {
			await loop.deliver(testerSays(`walk ${walk}`));
			await until(() => walked > walk || nudged());
		}

		await until(() => requests.some((context) => lastText(context).startsWith("Entry")));
		await loop.stop();

		const refused = requests.find((context) => lastText(context).startsWith("Refused"));
		const done = requests.find((context) => lastText(context).startsWith("Done"));
		const reread = requests.find((context) => lastText(context).startsWith("Entry"));
		const trimmed = [...index.matchAll(/^\d+\tresult read\t[\d,]+\t.*→ (ORIGINAL-\d+)/gm)].map((match) => match[1] ?? "");
		const readResults = (done?.messages ?? []).flatMap((message) => (message.role === "toolResult" && message.toolName === "read" ? [messageText(message.content)] : []));

		expect(nudged()).toBe(true);
		expect(refused === undefined ? "" : lastText(refused)).toContain("no entry 1000000 in the index");
		expect(trimmed.length).toBeGreaterThan(1);

		for (const marker of trimmed) expect(readResults.filter((result) => result.includes(marker))).toEqual([]);
		expect(readResults.filter((result) => result.includes("a walk's file"))).toHaveLength(trimmed.length);
		expect(reread === undefined ? "" : lastText(reread)).toContain(`${trimmed[0]} ${"stone ".repeat(700)}`);
		const conversation = readFileSync(t.runtime.layout.conversation, "utf8");

		for (const marker of trimmed) expect(conversation).toContain(`${marker} ${"stone ".repeat(700)}`);
		const trace = readTrace(t.runtime.layout.trace);

		expect(trace.filter((line) => line.kind === "compaction")).toEqual([]);
		expect(trace.filter((line) => line.kind === "tool-call" && line.name === "compact").map((line) => line.attrs["action"])).toEqual(["list", "edit", "edit", "read"]);
		expect(trace.filter((line) => line.kind === "turn" && line.name === "main" && JSON.stringify(line.attrs["toolCalls"]) === '["compact"]')).toHaveLength(4);
	} finally {
		await loop.stop();
		await t.stop();
	}
}, 60_000);

test("a model that ignores the nudge gets it once, and the game summary runs only at the blocking threshold, traced as a compaction", async () => {
	const requests: TranscriptContext[] = [];

	const asksForSummary = (context: TranscriptContext): boolean => context.messages.some((message: Message) => JSON.stringify(message.content).includes("<conversation>"));

	const respond = (context: TranscriptContext): AssistantMessage => {
		requests.push(structuredClone(context));

		return fauxAssistantMessage(fauxText(asksForSummary(context) ? "## Objective\nwalk" : "ok"));
	};

	const { t, loop } = await shelleyLoop(respond, 10_000, { background_start_tokens: 1_000, keep_recent_tokens: 10, reserve_tokens: 1_000 });

	try {
		const compactions = () => readTrace(t.runtime.layout.trace).filter((line) => line.kind === "compaction");

		for (let round = 0; round < 20 && compactions().length === 0; round++) {
			const answered = requests.length;

			await loop.deliver(testerSays(`walk ${round} ${"north ".repeat(600)}`));
			await until(() => requests.length > answered);
		}

		await until(() => compactions().length > 0);
		await loop.stop();

		const trace = readTrace(t.runtime.layout.trace);
		const first = trace.findIndex((line) => line.kind === "compaction");

		const contextOf = (line: (typeof trace)[number]): number => {
			const { input, output, cacheRead, cacheWrite } = Value.Parse(Tokens, line.attrs["tokens"]);

			return input + output + cacheRead + cacheWrite;
		};

		const before = trace.slice(0, first).filter((line) => line.kind === "turn");

		expect(first).toBeGreaterThan(-1);
		expect(trace[first]).toMatchObject({ name: "summary", status: "ok" });
		expect(Math.max(...before.map(contextOf))).toBeGreaterThan(7_000);

		const nudges = requests
			.slice(0, requests.findIndex(asksForSummary))
			.flatMap((context) => context.messages)
			.flatMap((message) => (message.role === "user" && NUDGE.test(untimed(messageText(message.content))) ? [message.timestamp] : []));

		expect(new Set(nudges).size).toBe(1);
		expect(JSON.stringify(requests.find(asksForSummary)?.messages)).toContain(OBJECTIVE);
		expect(JSON.stringify(requests.find(asksForSummary)?.messages)).not.toContain("context summarization assistant");
	} finally {
		await loop.stop();
		await t.stop();
	}
}, 60_000);
