import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { parseBotName } from "../src/bot-name.ts";
import { parseCommand, runChatDriver, type DriverEvent } from "../src/chat-driver.ts";
import { startLocalServer, type LocalServer } from "./local-server.ts";
import { until } from "./support.ts";

let server: LocalServer;

let logsRoot: string;

beforeEach(async () => {
	server = await startLocalServer();
	logsRoot = mkdtempSync(join(tmpdir(), "chat-driver-"));
});

afterEach(() => {
	server.close();
	rmSync(logsRoot, { recursive: true, force: true });
});

/** A command source the test feeds by hand, like the pipe the live test writes to. */
function commandPipe() {
	const queue: string[] = [];
	let wake: (() => void) | undefined;

	async function* commands() {
		for (;;) {
			const line = queue.shift();

			if (line === undefined) await new Promise<void>((resolve) => (wake = resolve));
			else yield line;
		}
	}

	return {
		send: (line: string) => {
			queue.push(line);
			wake?.();
		},
		commands: commands(),
	};
}

const heardTexts = (events: readonly DriverEvent[]) => events.flatMap((event) => (event.kind === "heard" ? [event.text] : []));

const name = parseBotName("tb_alpha").unwrap();

describe("parseCommand", () => {
	test("say keeps the text exactly, spaces included", () => {
		hegel.test((tc) => {
			const text = tc.draw(gs.text({ minSize: 1 }).filter((candidate) => !candidate.includes("\n")));

			expect(parseCommand(`say ${text}`).unwrap()).toEqual({ kind: "say", text });
		});
	});

	test("leave, and nothing else, is leave", () => {
		expect(parseCommand("leave").unwrap()).toEqual({ kind: "leave" });
		expect(parseCommand("leave now").isErr()).toBe(true);
		expect(parseCommand("say ").isErr()).toBe(true);
		expect(parseCommand("shout hi").isErr()).toBe(true);
	});
});

describe("the chat driver", () => {
	test("says each line in order, records what it hears, and leaves on command", async () => {
		const events: DriverEvent[] = [];
		const pipe = commandPipe();
		const finished = runChatDriver({ server: { host: "127.0.0.1", port: server.port }, name, commands: pipe.commands, record: (event) => events.push(event) });

		await until(() => events.some((event) => event.kind === "joined"));
		pipe.send("say ping");
		pipe.send("say ping");
		pipe.send("say hello  there");
		await until(() => events.filter((event) => event.kind === "heard" && event.position === "chat").length === 3);
		pipe.send("leave");

		expect(await finished).toBe(0);
		expect(server.chatReceived.map((line) => line.message)).toEqual(["ping", "ping", "hello  there"]);
		expect(events.map((event) => event.kind)).toEqual(["joined", "said", "said", "said", "heard", "heard", "heard", "ended"]);
		expect(heardTexts(events)).toEqual(["<tb_alpha> ping", "<tb_alpha> ping", "<tb_alpha> hello  there"]);
		await server.waitFor(() => server.leavers.includes("tb_alpha"));
	});

	test("an unknown command is recorded as an error and the bot goes on", async () => {
		const events: DriverEvent[] = [];
		const pipe = commandPipe();
		const finished = runChatDriver({ server: { host: "127.0.0.1", port: server.port }, name, commands: pipe.commands, record: (event) => events.push(event) });

		await until(() => events.some((event) => event.kind === "joined"));
		pipe.send("dance");
		pipe.send("say still here");
		await server.waitFor(() => server.chatReceived.length === 1);
		pipe.send("leave");
		await finished;

		expect(events.map((event) => event.kind).slice(0, 3)).toEqual(["joined", "error", "said"]);
	});

	test("a kick ends the run with the reason recorded, without a leave command", async () => {
		const events: DriverEvent[] = [];
		const pipe = commandPipe();
		const finished = runChatDriver({ server: { host: "127.0.0.1", port: server.port }, name, commands: pipe.commands, record: (event) => events.push(event) });

		await until(() => events.some((event) => event.kind === "joined"));
		server.player("tb_alpha").end("flying is not allowed");

		expect(await finished).toBe(0);
		expect(events.map((event) => event.kind)).toContain("kicked");
		expect(events.at(-1)?.kind).toBe("ended");
	});

	test("a server that cannot be reached is an error event and exit 1", async () => {
		const events: DriverEvent[] = [];

		const code = await runChatDriver({ server: { host: "127.0.0.1", port: 1 }, name, commands: commandPipe().commands, record: (event) => events.push(event), joinTimeoutMs: 2_000 });

		expect(code).toBe(1);
		expect(events.map((event) => event.kind)).toEqual(["error"]);
	});

	test("the command line reads commands from stdin and writes the events file", async () => {
		const eventsFile = join(logsRoot, "bot.jsonl");
		const env = { ...process.env, MC_SERVER_HOST: "127.0.0.1", MC_SERVER_PORT: String(server.port) };
		const command = Bun.spawn(["bun", "run", "src/chat-driver.ts", "--name", "tb_alpha", "--events", eventsFile], { cwd: join(import.meta.dir, ".."), env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });

		command.stdin.write("say from stdin\n");
		command.stdin.flush();
		await server.waitFor(() => server.chatReceived.length === 1);
		command.stdin.write("leave\n");
		command.stdin.flush();

		expect(await command.exited).toBe(0);
		const lines: { t: string; kind: string; text?: string }[] = readFileSync(eventsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		expect(lines.map((line) => line.kind)).toContain("joined");
		expect(lines.find((line) => line.kind === "said")?.text).toBe("from stdin");
		expect(lines.every((line) => !Number.isNaN(Date.parse(line.t)))).toBe(true);
		expect(server.chatReceived).toEqual([{ player: "tb_alpha", message: "from stdin" }]);
	});
});
