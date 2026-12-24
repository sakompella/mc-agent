import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { serverDirOf } from "@lamo/liveeval/run-files";
import type { AssistantMessage, Message } from "../../sandbox/src/records.ts";
import { exportRun } from "../src/distill/export.ts";
import type { Run } from "../src/distill/select.ts";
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

const run = (agentDir: string): Run => ({
	id: "r",
	player: undefined,
	runDir: agentDir,
	serverDir: agentDir,
	agentDir,
	binary: false,
	task: "test",
	objective: "test",
	capS: 100,
	mainModel: "sonnet",
	valid: true,
	done: true,
	milestones: 0,
	teamRun: undefined,
	episode: "r",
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
		const team = await exportRun({ ...run(dir), teamRun: "team" }, { ...options, dryRun: true }, tokens, never);

		if (team.kind !== "exported") throw new Error(team.why);
		expect(team.tail).toBe("team-tail");
		expect(team.notes.map((note) => note.at)).toEqual([0, 2, 4, 6, 8]);
		const kept = await exportRun(run(dir), { ...options, dryRun: true, keepIdle: true }, tokens, never);
		expect(kept.kind === "exported" && kept.notes.every((note) => note.fate === "kept")).toBe(true);
	} finally {
		rmSync(dir, { recursive: true });
	}
});

test("a contradicted claim in the team's telemetry untrains the player's turn that started the program saying it, not a later poll nor for a teammate's words; an empty turn is left out; masked thinking trains less but costs the same", async () => {
	const root = mkdtempSync(join(tmpdir(), "distill-export-"));
	const dir = join(root, "member");
	const start = "const run = async () => { for (let i = 1; i <= 3; i++) { await bot.dig(); await core.say(`Dug block ${i} of 3.`); } };";

	try {
		mkdirSync(join(root, "team"));
		mkdirSync(dir);
		fixture(dir, [
			assistant(
				[
					{ type: "thinking", thinking: "Write the dig program and start it." },
					{ type: "toolCall", id: "a", name: "bash", arguments: { command: `cat > code/run.ts <<'EOF'\n${start}\nEOF\nbun run code/run.ts > out.log &` } },
				],
				1000,
			),
			{ role: "toolResult", toolCallId: "a", toolName: "bash", content: [{ type: "text", text: "exit code 0" }], isError: false, timestamp: 1500 },
			assistant([{ type: "thinking", thinking: "The pit is next." }], 2000),
			{ role: "user", content: "[event] a heartbeat", timestamp: 2500 },
			assistant([{ type: "toolCall", id: "b", name: "bash", arguments: { command: "sleep 5; cat out.log" } }], 3000),
			{ role: "toolResult", toolCallId: "b", toolName: "bash", content: [{ type: "text", text: "exit code 0" }], isError: false, timestamp: 3500 },
		]);

		const span = (span: string, parent: string | null, kind: string, name: string, at: number, attrs: Record<string, string> = {}, lasts = 400) =>
			JSON.stringify({ span, parent, kind, name, start: new Date(at).toISOString(), end: new Date(at + lasts).toISOString(), status: "ok", attrs });

		const trace = [
			span("t0", null, "turn", "main", 1001),
			span("c0", "t0", "tool-call", "bash", 1100),
			span("b0", "c0", "bash", "bash", 1100),
			span("x0", "b0", "execution", "execution", 1200, {}, 2300),
			span("d0", "x0", "game-action", "dig", 1300),
			span("t1", null, "turn", "main", 2000),
			span("t2", null, "turn", "main", 3000),
			span("s3", "x0", "game-action", "say", 3150, { text: "Dug block 3 of 3." }),
		];

		writeFileSync(join(dir, "control", "trace.jsonl"), trace.join("\n"));

		const server = [
			{ tick: 1, type: "tick", ms: 900, player: "lamo", y: 64 },
			{ tick: 2, type: "chat", ms: 3250, player: "lamo", message: "Dug block 3 of 3." },
			{ tick: 3, type: "chat", ms: 3260, player: "teammate", message: "Dug block 3 of 3." },
		];

		const telemetry = (events: readonly object[]) => writeFileSync(join(root, "team", "server.jsonl"), events.map((event) => JSON.stringify(event)).join("\n"));

		telemetry(server);
		const never = async (): Promise<never> => Promise.reject(new Error("must not summarize"));
		const tokens = { messages: async (messages: readonly unknown[]) => ({ base: 0, counts: messages.map((message) => JSON.stringify(message).length) }), close: () => {} };
		const digging = { ...run(dir), player: "lamo", teamRun: "team", serverDir: serverDirOf(dir, "team"), objective: "Dig straight down 3 blocks, then pillar back up." };

		const exported = async (extra: Partial<Parameters<typeof exportRun>[1]>, played: Partial<Run> = {}) => {
			const result = await exportRun({ ...digging, ...played }, { ...options, unit: "turn", dryRun: true, ...extra }, tokens, never);

			if (result.kind !== "exported") throw new Error(result.why);

			return { fates: result.notes.map((note) => note.fate), examples: result.examples.map((example) => example.meta), unchecked: result.claimsUnchecked };
		};

		expect(await exported({})).toMatchObject({ fates: ["false-claim", "empty", "kept"], unchecked: false });
		expect(await exported({}, { player: undefined })).toMatchObject({ fates: ["kept", "empty", "kept"], unchecked: true });
		const thinking = await exported({ thinking: "thinking", keepFalseClaims: true });
		const masked = await exported({ thinking: "thinking", maskThinking: true, keepFalseClaims: true });

		expect([thinking.fates, masked.fates]).toEqual([
			["kept", "kept", "kept"],
			["kept", "empty", "kept"],
		]);
		expect(masked.examples.map((meta) => meta.tokens)).toEqual(thinking.examples.filter((meta) => meta.turns[0] !== 2).map((meta) => meta.tokens));
		expect(masked.examples[0]?.trained).toBeLessThan(thinking.examples[0]?.trained ?? 0);
		telemetry(server.filter((event) => event.player !== "lamo"));
		expect((await exported({})).fates).toEqual(["kept", "empty", "kept"]);
	} finally {
		rmSync(root, { recursive: true });
	}
});

test("an export that loses a run to an error writes the others, names the run and exits 1", async () => {
	const root = mkdtempSync(join(tmpdir(), "distill-lost-"));

	const recorded = (id: string): string => {
		const dir = join(root, id);

		mkdirSync(join(dir, "agent", "records"), { recursive: true });
		writeFileSync(
			join(dir, "run.json"),
			JSON.stringify({
				outcome: "scored",
				validity: { status: "ok" },
				task: { id: "T1", objective: "Make a crafting table.", cap_s: 600 },
				agent: { models: { main: "claude-sonnet-5-5" }, run_dir: join(dir, "agent") },
				verifier: { done: true },
			}),
		);

		return dir;
	};

	try {
		const lost = recorded("lost");

		writeFileSync(join(lost, "agent", "records", "session.sqlite"), "not a database, as a copy cut short leaves it");
		// The token counter is not asked for a run that cannot be read, so the training project need not be synced.
		writeFileSync(join(root, "uv"), "#!/bin/sh\nexec cat\n");
		chmodSync(join(root, "uv"), 0o755);

		const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/distill-export.ts"), "--dry-run", "--out", join(root, "out"), recorded("empty"), lost], {
			env: { ...process.env, PATH: `${root}:${process.env["PATH"] ?? ""}` },
			stdout: "ignore",
			stderr: "pipe",
		});

		const [said, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);

		const rows = readFileSync(join(root, "out", "runs.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((row) => JSON.parse(row));

		expect(rows.map((row) => [row.id, row.result])).toEqual([
			["empty", "no main conversation"],
			["lost", expect.stringContaining("failed: ")],
		]);
		expect(said).toContain("1 run failed and is not in the export: lost");
		expect(code).toBe(1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
