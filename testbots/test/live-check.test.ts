import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseBotName } from "../src/bot-name.ts";
import { runLiveCheck } from "../src/live-check.ts";
import { startLocalServer, type LocalServer } from "./local-server.ts";

let server: LocalServer;

let logsRoot: string;

beforeEach(async () => {
	server = await startLocalServer();
	logsRoot = mkdtempSync(join(tmpdir(), "testbots-logs-"));
});

afterEach(() => {
	server.close();
	rmSync(logsRoot, { recursive: true, force: true });
});

const eventsOf = (dir: string): { kind: string; at: string; text?: string }[] =>
	readFileSync(join(dir, "events.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));

describe("the live check", () => {
	test("joins, chats, hears the echo and leaves, leaving a run directory", async () => {
		const name = parseBotName("tb_alpha").unwrap();

		const { dir, summary } = await runLiveCheck({ server: { host: "127.0.0.1", port: server.port }, name, logsRoot });

		expect(readdirSync(logsRoot)).toEqual([expect.stringMatching(/^\d{8}T\d{6}Z-tb_alpha$/)]);
		expect(eventsOf(dir).map((event) => event.kind)).toEqual(["join", "chat_sent", "chat_received", "end"]);
		expect(eventsOf(dir).find((event) => event.kind === "chat_received")?.text).toBe("<tb_alpha> live check from tb_alpha");
		expect(JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"))).toEqual(summary);
		expect(summary).toMatchObject({
			name: "tb_alpha",
			host: "127.0.0.1",
			port: server.port,
			version: "1.21.11",
			outcome: "ok",
			failure: null,
			chat_sent: "live check from tb_alpha",
			chat_received: "<tb_alpha> live check from tb_alpha",
			events: 4,
		});
		expect(server.chatReceived).toEqual([{ player: "tb_alpha", message: "live check from tb_alpha" }]);
		await server.waitFor(() => server.leavers.includes("tb_alpha"));
	});

	test("a server that cannot be reached is a failed check with the error recorded", async () => {
		const name = parseBotName("tb_alpha").unwrap();

		const { dir, summary } = await runLiveCheck({ server: { host: "127.0.0.1", port: 1 }, name, logsRoot, joinTimeoutMs: 2_000 });

		expect(summary.outcome).toBe("failed");
		expect(summary.failure).toContain("ECONNREFUSED");
		expect(eventsOf(dir).map((event) => event.kind)).toEqual(["error"]);
	});

	test("no chat line within the timeout is a failed check, and the bot still leaves", async () => {
		const name = parseBotName("tb_alpha").unwrap();
		server.echoChat = false;

		const { summary } = await runLiveCheck({ server: { host: "127.0.0.1", port: server.port }, name, logsRoot, chatTimeoutMs: 300 });

		expect(summary.outcome).toBe("failed");
		expect(summary.chat_received).toBeNull();
		await server.waitFor(() => server.leavers.includes("tb_alpha"));
	});

	test("the command line reads the server from the environment, exits 0 and prints the run directory", async () => {
		const env = { ...process.env, MC_SERVER_HOST: "127.0.0.1", MC_SERVER_PORT: String(server.port) };
		const command = Bun.spawn(["bun", "run", "src/live-check.ts", "--name", "tb_alpha", "--logs", logsRoot], { cwd: join(import.meta.dir, ".."), env, stdout: "pipe", stderr: "pipe" });

		const output = await new Response(command.stdout).text();

		expect(await command.exited).toBe(0);
		expect(output).toContain(`run directory: ${logsRoot}`);
		expect(readdirSync(logsRoot)).toHaveLength(1);
	});
});
