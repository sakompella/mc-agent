import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Message } from "../../sandbox/src/records.ts";
import { RUN_OVER, stopNudge } from "../../sandbox/src/main-loop/prompts.ts";
import { Effect } from "effect";
import { scoringOf } from "@lamo/liveeval/bench-scoring";
import { drawTask, taskNamed } from "@lamo/liveeval/bench-tasks";
import { idleTail, stopReplies, tagRun } from "../src/distill/tags.ts";
import { taggedRunOf } from "../src/failure-tags.ts";

const assistant = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage => ({
	role: "assistant",
	content,
	api: "anthropic-messages",
	provider: "claude",
	model: "inkling",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	stopReason,
	timestamp: 0,
});

const user = (content: string): Message => ({ role: "user", content, timestamp: 0 });

const text = (said: string): AssistantMessage => assistant([{ type: "text", text: said }]);

const call = assistant([{ type: "toolCall", id: "a", name: "bash", arguments: { command: "bun run code/dig.ts" } }], "toolUse");

const nudge = user(`[10:00:00 UTC, 0:01:00 elapsed] ${stopNudge(240_000, ["Holding now: 2 dirt."])}`);

const at = (seconds: number): string => new Date(Date.UTC(2026, 11, 2, 10, 0, seconds)).toISOString();

/** A trace line of a span that runs from `start` to `end` seconds into the run; `end` null for one still running. */
const span = (kind: string, name: string, start: number, end: number | null, attrs: Record<string, number> = {}) =>
	JSON.stringify({ kind, name, parent: kind === "turn" ? null : "p", start: at(start), end: end === null ? null : at(end), status: "ok", attrs });

const withTrace = (lines: readonly string[], check: (dir: string) => void): void => {
	const dir = mkdtempSync(join(tmpdir(), "distill-tags-"));

	try {
		mkdirSync(join(dir, "control"));
		writeFileSync(join(dir, "control", "trace.jsonl"), `${lines.join("\n")}\n{truncated`);
		check(dir);
	} finally {
		rmSync(dir, { recursive: true });
	}
};

const turns = [span("turn", "main", 0, 5), span("turn", "main", 200, 204), span("phase", "post-run", 300, 330)];

test("the idle tail runs from the last game action to the post-run phase", () => {
	withTrace([...turns, span("game-action", "move", 10, 12), span("game-action", "look", 100, 101), span("game-action", "say", 310, 311)], (dir) => {
		expect(idleTail(dir)).toBe(199_000);
	});
});

test("waiting on a running program or a pending heartbeat is not idle", () => {
	withTrace([...turns, span("game-action", "move", 10, 12), span("execution", "execution", 20, 280)], (dir) => expect(idleTail(dir)).toBe(20_000));
	withTrace([...turns, span("game-action", "move", 10, 12), span("execution", "execution", 20, null)], (dir) => expect(idleTail(dir)).toBe(0));
	withTrace([...turns, span("game-action", "move", 10, 12), span("event", "heartbeat", 250, 250, { ms: 60_000 })], (dir) => expect(idleTail(dir)).toBe(0));
	withTrace([...turns, span("execution", "execution", 305, 320)], (dir) => expect(idleTail(dir)).toBe(300_000));
	withTrace([], (dir) => expect(idleTail(dir)).toBe(0));
});

test("stop replies are text-only answers to stop nudges during play", () => {
	const quitting = [user("Objective: dig."), call, nudge, text("I'm stopping here."), nudge, text("Still done."), nudge, call, nudge, text("I'm out of time.")];
	expect(stopReplies(quitting)).toBe(3);
	expect(stopReplies([user("Objective: dig."), call, text("Waiting for the program to report."), user("[event] program ended"), call])).toBe(0);
	expect(stopReplies([nudge, assistant([{ type: "text", text: "" }], "error"), user(RUN_OVER), text("The run went badly.")])).toBe(0);
	expect(stopReplies([call, user(RUN_OVER), nudge, text("Done.")])).toBe(0);
});

test("early_quit needs a long idle tail or repeated stop replies, and spares a done run", () => {
	const run = { objective: "Get three pieces of raw meat.", done: false, said: undefined, frames: true, reads: [], capS: 600 };

	withTrace([...turns, span("game-action", "move", 10, 12), span("game-action", "look", 100, 101)], (dir) => {
		expect(tagRun({ ...run, agentDir: dir }).tags).toContain("early_quit");
		expect(tagRun({ ...run, agentDir: dir }, 250_000).tags).not.toContain("early_quit");
		expect(tagRun({ ...run, done: true, agentDir: dir }).tags).not.toContain("early_quit");
	});

	withTrace([...turns, span("game-action", "move", 10, 12), span("game-action", "look", 290, 291)], (dir) => {
		expect(tagRun({ ...run, agentDir: dir }).evidence.idleTailMs).toBe(9_000);
		expect(tagRun({ ...run, agentDir: dir }).tags).not.toContain("early_quit");
	});
});

test("a 90 s task's idle tail limit is a third of its cap, so a 40 s idle tail quits it early", () => {
	const run = { objective: "Kill the cow nearby.", done: false, said: undefined, frames: true, reads: [], capS: 90 };

	withTrace([span("turn", "main", 0, 5), span("game-action", "move", 10, 40), span("phase", "post-run", 80, 90)], (dir) => {
		expect(tagRun({ ...run, agentDir: dir }).tags).toContain("early_quit");
		expect(tagRun({ ...run, capS: 600, agentDir: dir }).tags).not.toContain("early_quit");
	});
});

test("an M1 run that is not done asks no question, so it gets no no_answer tag", () => {
	const task = taskNamed("M1");

	if (task === undefined) throw new RangeError("no task M1");
	const { verifier } = Effect.runSync(drawTask(task, 7));
	const { done, milestones, bench } = scoringOf(verifier, Effect.succeed([])).fields;

	withTrace([span("turn", "main", 0, 5)], (dir) => {
		const record = {
			task: { id: "bench/M1", objective: "Make a crafting table.", cap_s: 90 },
			agent: { models: { main: "sonnet" }, run_dir: dir, switches: { frames: false, entities: true } },
			verifier: { done, milestones, bench },
		};

		const tagged = taggedRunOf(dir, record);

		expect(tagged.said).toBeUndefined();
		expect(tagRun(tagged).tags).not.toContain("no_answer");
	});
});
