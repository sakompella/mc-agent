import { join } from "node:path";
import { parseArgs } from "node:util";
import { parseBotName, type BotName } from "./bot-name.ts";
import { startRun, type RunEvent, type Summary } from "./run-directory.ts";
import { parseSiteEnv, serverFrom } from "./site-env.ts";
import { joinServer, type BotEvent, type Server } from "./test-bot.ts";
import { MINECRAFT_VERSION } from "./version.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");

export type LiveCheck = {
	readonly server: Server;
	readonly name: BotName;
	readonly logsRoot: string;
	readonly chatTimeoutMs?: number;
	readonly joinTimeoutMs?: number;
};

function toRunEvent(event: BotEvent): RunEvent {
	switch (event.kind) {
		case "chat":
			return { kind: "chat_received", position: event.line.position, text: event.line.text };
		case "kicked":
			return { kind: "kicked", reason: event.reason };
		case "error":
			return { kind: "error", message: event.message };
		case "ended":
			return { kind: "end", reason: event.reason };
		default: {
			const unhandled: never = event;

			return unhandled;
		}
	}
}

/**
 * Joins, says one line, waits to receive a chat line (its own echo or another player's), and leaves.
 * Everything is recorded in a new run directory under `logsRoot`, whether it works or not.
 */
export async function runLiveCheck({ server, name, logsRoot, chatTimeoutMs = 10_000, joinTimeoutMs }: LiveCheck): Promise<{ dir: string; summary: Summary }> {
	const startedAt = new Date();
	const run = startRun(logsRoot, name, startedAt);
	let eventCount = 0;

	const record: typeof run.record = (event) => {
		eventCount++;
		run.record(event);
	};

	const base = { name, host: server.host, port: server.port, version: MINECRAFT_VERSION, started_at: startedAt.toISOString() };

	const finish = (outcome: Summary["outcome"], failure: string | null, chatSent: string | null, chatReceived: string | null) => {
		const summary: Summary = { ...base, ended_at: new Date().toISOString(), outcome, failure, chat_sent: chatSent, chat_received: chatReceived, events: eventCount };
		run.finish(summary);

		return { dir: run.dir, summary };
	};

	const joined = await joinServer(server, name, joinTimeoutMs);

	if (joined.isErr()) {
		record({ kind: "error", message: joined.error.message });

		return finish("failed", joined.error.message, null, null);
	}

	const bot = joined.value;
	record({ kind: "join", name, host: server.host, port: server.port, version: MINECRAFT_VERSION });
	bot.onEvent((event) => record(toRunEvent(event)));

	const text = `live check from ${name}`;
	const heard = bot.waitForChat((line) => line.position === "chat", chatTimeoutMs);
	bot.say(text);
	record({ kind: "chat_sent", text });
	const received = await heard;
	await bot.leave();

	return received.match({
		ok: (line) => finish("ok", null, text, line.text),
		err: (error) => finish("failed", error.message, text, null),
	});
}

async function main(): Promise<number> {
	const { values } = parseArgs({ args: Bun.argv.slice(2), options: { name: { type: "string", default: "tb_alpha" }, logs: { type: "string", default: join(REPO_ROOT, "logs", "testbots") } } });
	const name = parseBotName(values.name ?? "tb_alpha");

	if (name.isErr()) return fail(name.error.message);

	const siteEnv = await Bun.file(join(REPO_ROOT, "run", "site.env")).text().catch(() => "");
	const server = serverFrom(parseSiteEnv(siteEnv), process.env);

	if (server.isErr()) return fail(server.error.message);

	console.log(`live check: ${name.value} -> ${server.value.host}:${server.value.port} as ${MINECRAFT_VERSION}`);
	const { dir, summary } = await runLiveCheck({ server: server.value, name: name.value, logsRoot: values.logs ?? join(REPO_ROOT, "logs", "testbots") });
	console.log(`${summary.outcome}${summary.failure === null ? "" : `: ${summary.failure}`}\nrun directory: ${dir}`);

	return summary.outcome === "ok" ? 0 : 1;
}

function fail(message: string): number {
	console.error(message);

	return 1;
}

if (import.meta.main) process.exit(await main());
