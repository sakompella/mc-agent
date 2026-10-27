import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BotName } from "./bot-name.ts";
import type { ChatPosition } from "./test-bot.ts";

export type RunEvent =
	| { readonly kind: "join"; readonly name: string; readonly host: string; readonly port: number; readonly version: string }
	| { readonly kind: "chat_sent"; readonly text: string }
	| { readonly kind: "chat_received"; readonly position: ChatPosition; readonly text: string }
	| { readonly kind: "kicked"; readonly reason: string }
	| { readonly kind: "error"; readonly message: string }
	| { readonly kind: "end"; readonly reason: string };

export type Summary = {
	readonly name: string;
	readonly host: string;
	readonly port: number;
	readonly version: string;
	readonly started_at: string;
	readonly ended_at: string;
	readonly outcome: "ok" | "failed";
	readonly failure: string | null;
	readonly chat_sent: string | null;
	readonly chat_received: string | null;
	readonly events: number;
};

export type Run = {
	readonly dir: string;
	record(event: RunEvent): void;
	finish(summary: Summary): void;
};

/** `20261015T080102Z`, safe in a file name. */
const stamp = (at: Date) =>
	at
		.toISOString()
		.replace(/[-:]/g, "")
		.replace(/\.\d+Z$/, "Z");

/** Creates `<logsRoot>/<UTC timestamp>-<name>/`. Events go to `events.jsonl` as they happen, the summary to `summary.json` at the end. */
export function startRun(logsRoot: string, name: BotName, at: Date): Run {
	const dir = join(logsRoot, `${stamp(at)}-${name}`);
	mkdirSync(dir, { recursive: true });
	const eventsFile = join(dir, "events.jsonl");

	return {
		dir,
		record: (event) => appendFileSync(eventsFile, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`),
		finish: (summary) => writeFileSync(join(dir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`),
	};
}
