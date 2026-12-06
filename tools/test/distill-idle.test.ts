import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Message } from "../../sandbox/src/records.ts";
import { timed } from "../../sandbox/src/main-loop/event-text.ts";
import { RUN_OVER, stopNudge } from "../../sandbox/src/main-loop/prompts.ts";
import { readPlay } from "../src/distill/session.ts";
import { idleTail, stopReplies } from "../src/distill/tags.ts";
import { idles } from "../src/distill/targets.ts";

const assistant = (content: AssistantMessage["content"], timestamp: number): AssistantMessage => ({
	role: "assistant",
	content,
	api: "anthropic-messages",
	provider: "claude",
	model: "inkling",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	stopReason: "stop",
	timestamp,
});

const user = (words: string, timestamp: number): Message => ({ role: "user", content: [{ type: "text", text: timed(new Date(timestamp).toISOString(), timestamp, words) }], timestamp });

const text = (words: string, timestamp: number): AssistantMessage => assistant([{ type: "text", text: words }], timestamp);

const bash = (timestamp: number): AssistantMessage => assistant([{ type: "toolCall", id: `c${timestamp}`, name: "bash", arguments: { command: "bun run code/dig.ts" } }], timestamp);

const BASE = Date.UTC(2026, 11, 2, 10, 0, 0);

/** A trace line of a span from `start` to `end` seconds into the run; a null `end` is a span the trace never closed. */
const span = (kind: string, name: string, start: number, end: number | null, attrs: Record<string, number | boolean | string> = {}) =>
	JSON.stringify({ kind, name, parent: kind === "turn" ? null : "p", start: new Date(BASE + start * 1000).toISOString(), end: end === null ? null : new Date(BASE + end * 1000).toISOString(), attrs });

const withTrace = (lines: readonly string[], check: (dir: string) => void): void => {
	const dir = mkdtempSync(join(tmpdir(), "distill-idle-"));

	try {
		mkdirSync(join(dir, "control"));
		writeFileSync(join(dir, "control", "trace.jsonl"), `${lines.join("\n")}\n`);
		check(dir);
	} finally {
		rmSync(dir, { recursive: true });
	}
};

const turns = [span("turn", "main", 0, 5), span("turn", "main", 200, 204), span("phase", "post-run", 300, 330)];

const ms = (seconds: number): number => BASE + seconds * 1000;

test("an execution the trace never closed keeps the player busy to the end of the run, for the masking of idle turns and for the idle tail alike", () => {
	const lines = [...turns, span("game-action", "move", 10, 12), span("bash", "bash", 20, 40), span("execution", "execution", 50, null)];
	const quiet = [text("Waiting for the program.", ms(100))];

	withTrace(lines, (dir) => {
		const play = readPlay(dir);

		expect(play.busy?.some(([start, end]) => start <= ms(100) && ms(100) < end)).toBe(true);
		expect(idles(quiet, play, 0)).toBe(false);
		expect(idleTail(dir)).toBe(0);
	});
});

test("every heartbeat counts as something the player waits on, one-shot or recurring and whether or not the trace says which", () => {
	const quiet = [text("Waiting for the heartbeat.", ms(100))];
	const lines = (attrs: Record<string, number | boolean | string>): string[] => [...turns, span("bash", "bash", 20, 40), span("event", "heartbeat", 90, 90, { ms: 60_000, ...attrs })];

	const variants: Record<string, number | boolean | string>[] = [{ every: false }, { every: true }, {}];

	for (const attrs of variants) {
		withTrace(lines(attrs), (dir) => {
			expect(idles(quiet, readPlay(dir), 0)).toBe(false);
			expect(idleTail(dir)).toBe(150_000);
		});
	}

	withTrace([...turns, span("bash", "bash", 20, 40)], (dir) => {
		expect(idles(quiet, readPlay(dir), 0)).toBe(true);
		expect(idleTail(dir)).toBe(260_000);
	});
});

test("a heartbeat cancelled at 30 s keeps the player busy only until then, in a trace that has no bash or execution span", () => {
	const [late, early] = [text("Nothing left to wait for.", ms(100)), text("Waiting for the heartbeat.", ms(20))];

	const lines = [
		span("turn", "main", 0, 5),
		span("event", "heartbeat", 10, 10, { id: "h1", ms: 600_000 }),
		span("event", "heartbeat.cancel", 30, 30, { heartbeat: "h1" }),
		span("phase", "post-run", 180, 200),
	];

	withTrace(lines, (dir) => {
		const play = readPlay(dir);

		expect(play.busy).toEqual([[ms(10), ms(30)]]);
		expect(idles([early], play, 0)).toBe(false);
		expect(idles([late], play, 0)).toBe(true);
		expect(idleTail(dir)).toBe(150_000);
	});
});

test("a recurring heartbeat set at 10 s every 10 s and cancelled at 45 s keeps the player busy from 10 s to 45 s, not only to its first beat", () => {
	const lines = [
		span("turn", "main", 0, 5),
		span("event", "heartbeat", 10, 10, { id: "h1", ms: 10_000, every: true }),
		span("event", "heartbeat.cancel", 45, 45, { heartbeat: "h1" }),
		span("phase", "post-run", 180, 200),
	];

	withTrace(lines, (dir) => {
		expect(readPlay(dir).busy).toEqual([[ms(10), ms(45)]]);
		expect(idleTail(dir)).toBe(135_000);
	});
});

test("early-quit tagging and idle-turn masking stop at the same post-run event and read the same nudges", () => {
	const nudge = (timestamp: number): Message => user(stopNudge(240_000, []), timestamp);

	const messages: Message[] = [
		user("Objective: dig.", ms(0)),
		bash(ms(1)),
		nudge(ms(60)),
		text("I'm stopping.", ms(61)),
		nudge(ms(120)),
		text("Still stopped.", ms(121)),
		user(RUN_OVER, ms(300)),
		nudge(ms(301)),
		text("Done.", ms(302)),
	];

	withTrace([...turns, span("bash", "bash", 1, 2)], (dir) => {
		const play = readPlay(dir);
		const played = messages.slice(0, 6);

		expect(stopReplies(messages, play.postRun)).toBe(2);
		expect(played.flatMap((_, at) => (idles(played, play, at) ? [at] : []))).toEqual([3, 5]);
	});
});
