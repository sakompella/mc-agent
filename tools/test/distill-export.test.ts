import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { AssistantMessage, Message } from "../../sandbox/src/records.ts";
import { exportRun } from "../src/distill/export.ts";
import { apiMisuse } from "../src/distill/tags.ts";

const assistant = (content: AssistantMessage["content"], timestamp = 0): AssistantMessage => ({
	role: "assistant",
	content,
	api: "anthropic-messages",
	provider: "claude",
	model: "sonnet",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	stopReason: "toolUse",
	timestamp,
});

const fixture = (dir: string, messages: readonly Message[]): void => {
	mkdirSync(join(dir, "records"));
	mkdirSync(join(dir, "control"));
	const db = new Database(join(dir, "records", "session.sqlite"));
	db.exec(
		"CREATE TABLE conversations (id INTEGER, owner_conversation_id INTEGER); INSERT INTO conversations VALUES (1, NULL); CREATE TABLE entries (id INTEGER, conversation_id INTEGER, record TEXT)",
	);
	const insert = db.prepare("INSERT INTO entries VALUES (?,1,?)");
	insert.run(0, JSON.stringify({ kind: "pi.system", model: [{ role: "system", content: "system", timestamp: 0 }] }));
	messages.forEach((message, i) => insert.run(i + 1, JSON.stringify({ kind: message.role === "assistant" ? "pi.assistant" : "pi.user", model: [message] })));
	db.close();
};

const run = (agentDir: string) => ({ id: "r", agentDir, task: "test", objective: "test", capS: 100, mainModel: "sonnet", valid: true, done: true, milestones: 0 });

const options = { thinking: "actions", unit: "segment", window: 65536, jitter: 0, keepFlagged: false } satisfies Parameters<typeof exportRun>[1];

test("an image anywhere in the main conversation excludes the whole teacher run before tokenization", async () => {
	const dir = mkdtempSync(join(tmpdir(), "distill-image-"));

	try {
		fixture(dir, [
			assistant([{ type: "text", text: "before" }]),
			{ role: "user", content: [{ type: "image", data: "", mimeType: "image/png" }], timestamp: 1 },
			assistant([{ type: "text", text: "after" }], 2),
		]);

		const result = await exportRun(
			run(dir),
			options,
			{
				messages: async () => {
					throw new Error("must not count");
				},
				close: () => {},
			},
			async () => {
				throw new Error("must not summarize");
			},
		);

		expect(result).toEqual({ kind: "skipped", why: "main conversation contains images: teacher actions depend on unseen input" });
	} finally {
		rmSync(dir, { recursive: true });
	}
});

test("export stops before the useful tail, including summary requests and summary examples", async () => {
	const dir = mkdtempSync(join(tmpdir(), "distill-tail-"));

	try {
		fixture(
			dir,
			Array.from({ length: 40 }, (_, at) => assistant([{ type: "text", text: "work" }], at * 1000)),
		);
		writeFileSync(join(dir, "control", "trace.jsonl"), [15000, 16000, 17000].map((at) => JSON.stringify({ kind: "event", name: "death", start: new Date(at).toISOString() })).join("\n"));
		let asked = 0;

		const result = await exportRun(run(dir), options, { messages: async (messages) => ({ base: 0, counts: messages.map(() => 3000) }), close: () => {} }, async () => {
			asked += 1;

			return { text: "summary", inputTokens: 1, outputTokens: 1, cached: false };
		});

		expect(result.kind).toBe("exported");

		if (result.kind !== "exported") throw new Error(result.why);
		expect(asked).toBeGreaterThan(0);
		expect(result.examples.every((example) => example.meta.turns.every((at) => at < 17))).toBe(true);
		expect(result.notes.every((note) => note.at < 17)).toBe(true);
	} finally {
		rmSync(dir, { recursive: true });
	}
});

test("api misuse pairs failed results to non-documentation calls by id", () => {
	const calls = assistant(
		["doc", "bad", "ok"].map(
			(id) =>
				({ type: "toolCall", id, name: "bash", arguments: { command: id === "doc" ? "cat /node_modules/mcsdk/README.md" : "bun run code/test.ts" } }) satisfies AssistantMessage["content"][number],
		),
	);

	const result = (toolCallId: string, text: string, isError = false): Message => ({ role: "toolResult", toolCallId, toolName: "bash", content: [{ type: "text", text }], isError, timestamp: 0 });
	expect(apiMisuse([calls, result("ok", "BadArgument"), result("doc", "exit code 1\nTypeError"), result("bad", "exit code 1\nTypeError"), result("orphan", "TypeError", true)])).toBe(1);
	expect(apiMisuse([calls, result("bad", "BadArgument", true)])).toBe(1);
	const outcome = 'walk ended: {"status":"error","error":{"kind":"BadArgument","field":"forward"}}';
	const stack = "TypeError: undefined is not an object (evaluating 'coords.z')\n      at /work/code/walk.ts:12:21";
	expect(apiMisuse([calls, result("bad", outcome)])).toBe(1);
	expect(
		apiMisuse([
			assistant([{ type: "toolCall", id: "tsc", name: "bash", arguments: { command: "bun x tsc code.ts 2>&1 | head" } }]),
			result("tsc", "code.ts(1,1): error TS2345: Argument of type boolean is not assignable"),
		]),
	).toBe(1);
	expect(apiMisuse([calls, result("bad", stack)])).toBe(1);
	const repeated = assistant([{ type: "toolCall", id: "bad", name: "bash", arguments: { command: "cat /node_modules/mcsdk/README.md" } }]);
	expect(apiMisuse([calls, result("bad", stack), repeated, result("bad", stack)])).toBe(1);
	expect(apiMisuse([calls, result("doc", outcome), result("doc", stack), result("ok", "pos: undefined")])).toBe(0);
});
