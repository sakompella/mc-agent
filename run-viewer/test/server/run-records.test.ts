import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSession } from "../../src/server/run-records.ts";
import type { Moment, ToolMoment } from "../../src/wire.ts";

const START = 1_800_000_000_000;

const sessionOf = (messages: ReadonlyArray<object>): string => {
	const path = join(mkdtempSync(join(tmpdir(), "run-records-test-")), "session.sqlite");
	const db = new Database(path);
	db.run("CREATE TABLE conversations (id INTEGER PRIMARY KEY, owner_conversation_id INTEGER, record TEXT)");
	db.run("CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER, record TEXT)");
	db.run("INSERT INTO conversations VALUES (1, NULL, '{}')");
	db.run("INSERT INTO entries VALUES (1, 1, ?)", [JSON.stringify({ model: messages })]);
	db.close();

	return path;
};

const toolsOf = (moments: ReadonlyArray<Moment>): ReadonlyArray<ToolMoment> => moments.flatMap((moment) => (moment.kind === "tool" ? [moment] : []));

test("a call that waited for the call before it in its message starts when its own run began", () => {
	const messages = [
		{
			role: "assistant",
			timestamp: START,
			durationMs: 1000,
			content: [
				{ type: "toolCall", id: "b", name: "bash", arguments: { command: "sleep 46" } },
				{ type: "toolCall", id: "r", name: "read", arguments: { path: "/work/frame.png" } },
			],
		},
		{ role: "toolResult", toolCallId: "b", toolName: "bash", isError: false, content: [{ type: "text", text: "ok" }], timestamp: START + 47_000, durationMs: 46_000 },
		{ role: "toolResult", toolCallId: "r", toolName: "read", isError: false, content: [{ type: "text", text: "ok" }], timestamp: START + 47_023, durationMs: 23 },
	];

	const [bash, read] = toolsOf(readSession(sessionOf(messages)));

	expect(bash?.end).toBe(START + 47_000);
	expect(bash?.at).toBe(START + 1000);
	expect(read?.at).toBe(START + 47_000);
	expect(read?.end).toBe(START + 47_023);
});

test("a result with no recorded duration starts when its call was issued", () => {
	const messages = [
		{ role: "assistant", timestamp: START, durationMs: 1000, content: [{ type: "toolCall", id: "r", name: "read", arguments: { path: "/work/a" } }] },
		{ role: "toolResult", toolCallId: "r", toolName: "read", isError: false, content: [{ type: "text", text: "ok" }], timestamp: START + 5000 },
	];

	expect(toolsOf(readSession(sessionOf(messages)))[0]?.at).toBe(START + 1000);
});
