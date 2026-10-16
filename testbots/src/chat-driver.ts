import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Result, TaggedError } from "better-result";
import { parseBotName, type BotName } from "./bot-name.ts";
import { serverFromSiteEnvFile } from "./site-env.ts";
import { joinServer, type BotEvent, type ChatPosition, type Server } from "./test-bot.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");

export class BadCommand extends TaggedError("BadCommand")<{ message: string }> {}

export type Command = { readonly kind: "say"; readonly text: string } | { readonly kind: "leave" };

/** One line of the events file, with a timestamp added when it is written. */
export type DriverEvent =
	| { readonly kind: "joined"; readonly name: string }
	| { readonly kind: "said"; readonly text: string }
	| { readonly kind: "heard"; readonly position: ChatPosition; readonly text: string }
	| { readonly kind: "kicked"; readonly reason: string }
	| { readonly kind: "error"; readonly message: string }
	| { readonly kind: "ended"; readonly reason: string };

/** `say <text>` says the text as it is, after the first space. `leave` ends the run. */
export function parseCommand(line: string): Result<Command, BadCommand> {
	if (line === "leave") return Result.ok({ kind: "leave" });

	const text = line.startsWith("say ") ? line.slice("say ".length) : "";

	if (text === "") return Result.err(new BadCommand({ message: `unknown command: "${line}"` }));

	return Result.ok({ kind: "say", text });
}

function toDriverEvent(event: BotEvent): DriverEvent {
	switch (event.kind) {
		case "chat":
			return { kind: "heard", position: event.line.position, text: event.line.text };
		case "kicked":
			return { kind: "kicked", reason: event.reason };
		case "error":
			return { kind: "error", message: event.message };
		case "ended":
			return { kind: "ended", reason: event.reason };
		default: {
			const unhandled: never = event;

			return unhandled;
		}
	}
}

export type ChatDriver = {
	readonly server: Server;
	readonly name: BotName;
	/** Commands, one per item: `say <text>` or `leave`. Running out of commands leaves too. */
	readonly commands: AsyncIterable<string>;
	readonly record: (event: DriverEvent) => void;
	readonly joinTimeoutMs?: number;
};

/**
 * Joins, then does what the commands say, in order, so the caller decides when each message goes out.
 * Every join, message sent and line heard goes to `record`. Resolves with 0 once the bot has left, 1 if it could not join.
 */
export async function runChatDriver({ server, name, commands, record, joinTimeoutMs }: ChatDriver): Promise<number> {
	const joined = await joinServer(server, name, joinTimeoutMs);

	if (joined.isErr()) {
		record({ kind: "error", message: joined.error.message });

		return 1;
	}

	const bot = joined.value;

	const connectionEnded = new Promise<null>((resolve) =>
		bot.onEvent((event) => {
			if (event.kind === "ended") resolve(null);
		}),
	);

	bot.onEvent((event) => record(toDriverEvent(event)));
	record({ kind: "joined", name });
	const lines = commands[Symbol.asyncIterator]();

	for (;;) {
		const next = await Promise.race([lines.next(), connectionEnded]);

		if (next === null || next.done) break;

		const command = parseCommand(next.value);

		if (command.isErr()) {
			record({ kind: "error", message: command.error.message });
			continue;
		}

		if (command.value.kind === "leave") break;

		bot.say(command.value.text);
		record({ kind: "said", text: command.value.text });
	}

	await bot.leave();

	return 0;
}

async function main(): Promise<number> {
	const { values } = parseArgs({ args: Bun.argv.slice(2), options: { name: { type: "string", default: "tb_alpha" }, events: { type: "string" } } });
	const name = parseBotName(values.name ?? "tb_alpha");

	if (name.isErr() || values.events === undefined) {
		console.error(name.isErr() ? name.error.message : "usage: bun run chat-driver --events FILE [--name tb_alpha]");

		return 1;
	}

	const server = await serverFromSiteEnvFile(join(REPO_ROOT, "run", "site.env"), process.env);

	if (server.isErr()) {
		console.error(server.error.message);

		return 1;
	}

	const eventsFile = values.events;
	const record = (event: DriverEvent) => appendFileSync(eventsFile, `${JSON.stringify({ t: new Date().toISOString(), ...event })}\n`);

	return runChatDriver({ server: server.value, name: name.value, commands: console, record });
}

if (import.meta.main) process.exit(await main());
