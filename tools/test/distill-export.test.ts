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

const run = (agentDir: string) => ({
	id: "r",
	runDir: agentDir,
	agentDir,
	binary: false,
	task: "test",
	objective: "test",
	capS: 100,
	mainModel: "sonnet",
	valid: true,
	done: true,
	milestones: 0,
	team: false,
	checked: null,
});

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

test("quit replies to stop nudges stay in a segment's history untrained, a team player's turns after its last productive action go, and nothing after the post-run event is a target", async () => {
	const dir = mkdtempSync(join(tmpdir(), "distill-quit-"));
	const said = (text: string, timestamp: number): Message => ({ role: "user", content: [{ type: "text", text: `[00:00:00 UTC, 0:00:00 elapsed] ${text}` }], timestamp });
	const act = (id: string, timestamp: number) => assistant([{ type: "toolCall", id, name: "bash", arguments: { command: "bun run code/mine.ts" } }], timestamp);
	const result = (id: string, timestamp: number): Message => ({ role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text: "mined 3" }], isError: false, timestamp });
	const quit = (timestamp: number) => assistant([{ type: "text", text: "I'm stopping: nothing more I can do." }], timestamp);
	const nudge = (timestamp: number) => said("The run is still going: 9 minutes left. Keep working.", timestamp);

	try {
		fixture(dir, [
			act("a", 1000),
			result("a", 2000),
			quit(3000),
			nudge(4000),
			quit(5000),
			nudge(6000),
			act("b", 7000),
			result("b", 8000),
			quit(9000),
			nudge(10_000),
			act("c", 200_000),
			result("c", 201_000),
			said("The run is over, and game input is closed. If the SDK got in your way, file it with papercut.", 300_000),
			assistant([{ type: "text", text: "I felt the run went badly." }], 301_000),
		]);

		const trace = [
			...[1000, 7000, 200_000].map((at) => ({ kind: "game-action", name: at === 200_000 ? "say" : "move", start: new Date(at + 100).toISOString() })),
			...[1000, 3000, 5000, 7000, 9000, 200_000].map((at) => ({ kind: "turn", name: "main", parent: null, start: new Date(at).toISOString(), attrs: { playedMs: at } })),
			{ kind: "bash", name: "bash", start: new Date(1000).toISOString(), end: new Date(2000).toISOString() },
		];

		writeFileSync(join(dir, "control", "trace.jsonl"), trace.map((line) => JSON.stringify(line)).join("\n"));
		const never = async (): Promise<never> => Promise.reject(new Error("must not summarize"));
		const tokens = { messages: async (messages: readonly unknown[]) => ({ base: 0, counts: messages.map(() => 10) }), close: () => {} };
		const solo = await exportRun(run(dir), { ...options, dryRun: true }, tokens, never);

		if (solo.kind !== "exported") throw new Error(solo.why);
		expect(solo.notes.map((note) => [note.at, note.fate])).toEqual([
			[0, "kept"],
			[2, "idle"],
			[4, "idle"],
			[6, "kept"],
			[8, "idle"],
			[10, "kept"],
		]);
		expect(solo.examples[0]?.meta.turns).toEqual([0, 6, 10]);
		const team = await exportRun({ ...run(dir), team: true }, { ...options, dryRun: true }, tokens, never);

		if (team.kind !== "exported") throw new Error(team.why);
		expect(team.tail).toBe("team-tail");
		expect(team.notes.map((note) => note.at)).toEqual([0, 2, 4, 6, 8]);
		const kept = await exportRun(run(dir), { ...options, dryRun: true, keepIdle: true }, tokens, never);
		expect(kept.kind === "exported" && kept.notes.every((note) => note.fate === "kept")).toBe(true);
	} finally {
		rmSync(dir, { recursive: true });
	}
});

test("a turn with no token that would train is left out, thinking counts as untrained under --mask-thinking, and a contradicted chat claim is untrained unless kept", async () => {
	const dir = mkdtempSync(join(tmpdir(), "distill-export-"));

	try {
		fixture(dir, [
			assistant([{ type: "toolCall", id: "a", name: "bash", arguments: { command: "bun run code/look.ts" } }], 1000),
			{ role: "toolResult", toolCallId: "a", toolName: "bash", content: [{ type: "text", text: "exit code 0" }], isError: false, timestamp: 1500 },
			assistant([{ type: "thinking", thinking: "The pit is next." }], 2000),
			{ role: "user", content: "[event] a heartbeat", timestamp: 2500 },
			assistant([{ type: "toolCall", id: "b", name: "bash", arguments: { command: "bun -e 'bot.dig(); core.say(\"I dug 3 blocks\")'" } }], 3000),
			{ role: "toolResult", toolCallId: "b", toolName: "bash", content: [{ type: "text", text: "exit code 0" }], isError: false, timestamp: 3500 },
		]);

		const server = [
			{ tick: 1, type: "tick", ms: 900, player: "lamo", y: 64 },
			{ tick: 2, type: "chat", ms: 3200, player: "lamo", message: "I dug 3 blocks" },
		];

		writeFileSync(join(dir, "server.jsonl"), server.map((event) => JSON.stringify(event)).join("\n"));
		const never = async (): Promise<never> => Promise.reject(new Error("must not summarize"));
		const tokens = { messages: async (messages: readonly unknown[]) => ({ base: 0, counts: messages.map(() => 10) }), close: () => {} };
		const digging = { ...run(dir), objective: "Dig straight down 3 blocks, then pillar back up." };

		const fates = async (extra: Partial<Parameters<typeof exportRun>[1]>) => {
			const result = await exportRun(digging, { ...options, unit: "turn", dryRun: true, ...extra }, tokens, never);

			if (result.kind !== "exported") throw new Error(result.why);

			return result.notes.map((note) => note.fate);
		};

		expect(await fates({})).toEqual(["kept", "empty", "false-claim"]);
		expect(await fates({ thinking: "thinking" })).toEqual(["kept", "kept", "false-claim"]);
		expect(await fates({ thinking: "thinking", maskThinking: true, keepFalseClaims: true })).toEqual(["kept", "empty", "kept"]);
	} finally {
		rmSync(dir, { recursive: true });
	}
});
