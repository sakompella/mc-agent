import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { Result, TaggedError } from "better-result";
import Type from "typebox";
import { Value } from "typebox/value";
import { parseBotName } from "./bot-name.ts";
import { startRun, type RunEvent } from "./run-directory.ts";
import { joinServer, type BotEvent, type TestBot } from "./test-bot.ts";
import { MINECRAFT_VERSION } from "./version.ts";

/** One chat line of a bench task's bot, said `atS` seconds after the run starts. */
export type Line = { readonly atS: number; readonly text: string };

/** What a bench task's bot says (`liveeval/src/bench-tasks.ts`). Where it stands is the evaluator's business: it teleports the bot. */
export type Script = { readonly lines: readonly Line[] };

export class BadScript extends TaggedError("BadScript")<{ message: string }> {}

const ScriptBody = Type.Object({ lines: Type.Array(Type.Object({ at_s: Type.Number({ minimum: 0 }), text: Type.String({ minLength: 1 }) })) });

/** `{"lines": [{"at_s": 20, "text": "how many cows are in the pen?"}]}`, as the evaluator writes it. */
export function parseScript(raw: string): Result<Script, BadScript> {
	const body = Result.try(() => JSON.parse(raw));

	if (body.isErr() || !Value.Check(ScriptBody, body.value)) {
		return Result.err(new BadScript({ message: `not a script: a lines array of at_s >= 0 and non-empty text: ${raw.slice(0, 120)}` }));
	}

	return Result.ok({ lines: body.value.lines.map((line) => ({ atS: line.at_s, text: line.text })) });
}

const LOOK_EVERY_MS = 1_000;

/**
 * Plays `script` once `go` resolves: says each line at its time, and between lines stands still facing the nearest player, as someone
 * waiting would. Items dropped next to it are picked up by the server. Resolves when `stop` resolves.
 */
export async function play(bot: TestBot, script: Script, go: Promise<void>, stop: Promise<void>, record: (event: RunEvent) => void): Promise<void> {
	const timers: ReturnType<typeof setTimeout>[] = [];

	const look = setInterval(() => {
		const nearest = bot.bot.nearestEntity((entity) => entity.type === "player");

		if (nearest !== null) void bot.bot.lookAt(nearest.position.offset(0, nearest.height, 0), true);
	}, LOOK_EVERY_MS);

	bot.standStill();

	await Promise.race([go, stop]);

	for (const line of script.lines) {
		timers.push(
			setTimeout(() => {
				bot.say(line.text);
				record({ kind: "chat_sent", text: line.text });
			}, line.atS * 1_000),
		);
	}

	await stop;

	timers.forEach(clearTimeout);
	clearInterval(look);
}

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
 * `bun run bench-bot --name tb_x --host H --port P --script JSON --logs DIR`: joins, prints `joined` on stdout, starts the script at a `go`
 * line on stdin, and leaves when stdin closes or on SIGTERM. Events go to `<logs>/<UTC timestamp>-<name>/events.jsonl`.
 */
async function main(): Promise<number> {
	const { values } = parseArgs({
		args: Bun.argv.slice(2),
		options: { name: { type: "string" }, host: { type: "string" }, port: { type: "string" }, script: { type: "string" }, logs: { type: "string" } },
	});

	const name = parseBotName(values.name ?? "");
	const script = parseScript(values.script ?? "");
	const port = Number(values.port);

	if (name.isErr()) return fail(name.error.message);

	if (script.isErr()) return fail(script.error.message);

	if (values.host === undefined || !Number.isInteger(port) || values.logs === undefined) return fail("bench-bot needs --host, --port and --logs");

	const run = startRun(values.logs, name.value, new Date());
	const joined = await joinServer({ host: values.host, port }, name.value);

	if (joined.isErr()) {
		run.record({ kind: "error", message: joined.error.message });

		return fail(joined.error.message);
	}

	const bot = joined.value;
	run.record({ kind: "join", name: name.value, host: values.host, port, version: MINECRAFT_VERSION });
	bot.onEvent((event) => run.record(toRunEvent(event)));
	console.log("joined");

	const input = createInterface({ input: process.stdin });
	const go = new Promise<void>((resolve) => input.on("line", (line) => line.trim() === "go" && resolve()));

	const stop = new Promise<void>((resolve) => {
		input.on("close", resolve);
		process.once("SIGTERM", resolve);
		bot.onEvent((event) => event.kind === "ended" && resolve());
	});

	await play(bot, script.value, go, stop, run.record);
	input.close();
	await bot.leave();

	return 0;
}

function fail(message: string): number {
	console.error(message);

	return 1;
}

if (import.meta.main) process.exit(await main());
