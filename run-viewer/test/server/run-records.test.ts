import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option } from "effect";
import { RunRecords } from "../../src/server/run-records.ts";
import { readSession } from "../../src/server/session-records.ts";
import type { Moment, ToolMoment } from "../../src/wire.ts";

const FIXTURE = new URL("../../../sandbox/test/fixtures/recorded-run", import.meta.url).pathname;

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

test("a turn's play time is the trace line's, and null in a run from before it was recorded", async () => {
	const work = mkdtempSync(join(tmpdir(), "run-records-test-"));
	const id = "live-161-c";
	const trace = join(work, "programming-runs", id, "control", "trace.jsonl");

	cpSync(FIXTURE, join(work, "programming-runs", id), { recursive: true });
	mkdirSync(join(work, "runs", id), { recursive: true });
	const [first, ...rest] = readFileSync(trace, "utf8").split("\n");
	const line = JSON.parse(first ?? "");

	writeFileSync(trace, [JSON.stringify({ ...line, attrs: { ...line.attrs, playedMs: 3400 } }), ...rest].join("\n"));
	const run = await Effect.runPromise(RunRecords.use((records) => records.read(id)).pipe(Effect.provide(RunRecords.layer({ runs: join(work, "programming-runs"), evals: join(work, "runs") }))));
	const turns = run.moments.flatMap((moment) => (moment.kind === "turn" ? [moment.playedMs] : []));

	expect(turns[0]).toBe(3400);
	expect(turns.slice(1).every((played) => played === null)).toBe(true);
	expect(turns.length).toBeGreaterThan(1);
});

test("a blob of a JPEG is served as one, and is no frame the broker observed", async () => {
	const work = mkdtempSync(join(tmpdir(), "run-records-test-"));
	const id = "live-161-c";
	const blobs = join(work, "programming-runs", id, "records", "blobs");

	cpSync(FIXTURE, join(work, "programming-runs", id), { recursive: true });
	mkdirSync(join(work, "runs", id), { recursive: true });
	mkdirSync(blobs, { recursive: true });
	writeFileSync(join(blobs, "a-png"), Buffer.from("png frame").toString("base64").replace(/^.{8}/, "iVBORw0K"));
	writeFileSync(join(blobs, "a-jpeg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]).toString("base64"));
	const layer = Effect.provide(RunRecords.layer({ runs: join(work, "programming-runs"), evals: join(work, "runs") }));
	const png = await Effect.runPromise(RunRecords.use((records) => records.image(id, "a-png")).pipe(layer));
	const jpeg = await Effect.runPromise(RunRecords.use((records) => records.image(id, "a-jpeg")).pipe(layer));
	const run = await Effect.runPromise(RunRecords.use((records) => records.read(id)).pipe(layer));
	const frames = run.moments.flatMap((moment) => (moment.kind === "frame" ? [moment.image] : []));

	expect([Option.getOrUndefined(png)?.type, Option.getOrUndefined(jpeg)?.type]).toEqual(["image/png", "image/jpeg"]);
	expect(frames).toContain("a-png");
	expect(frames).not.toContain("a-jpeg");
});
