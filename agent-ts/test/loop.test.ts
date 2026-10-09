import { describe, expect, test } from "bun:test";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { LOG_KEYS } from "./python-log-keys.ts";
import { logLines } from "../src/log.ts";
import { runEpisode, type RunResult } from "../src/run.ts";
import { act, done, FakeGame, forward, imagesIn, ManualClock, scriptedModel, type Turn } from "./support.ts";

type Setup = { seconds?: number; maxSteps?: number; beforeStep?: (n: number, clock: ManualClock) => void };

async function play(turns: readonly Turn[], setup: Setup = {}) {
	const clock = new ManualClock();
	const game = new FakeGame(clock);
	const requests: { images: number; messages: number }[] = [];
	let call = 0;
	const { models, ref } = scriptedModel(turns, (context) => {
		setup.beforeStep?.(call++, clock);
		requests.push({ images: imagesIn(context.messages), messages: context.messages.length });
	});
	const result = await runEpisode({
		storage: new MemoryStorage(),
		models,
		model: ref,
		thinkingLevel: "medium",
		game,
		clock,
		episode: { objective: "walk to the gold block", seconds: setup.seconds ?? 60, maxSteps: setup.maxSteps ?? 200, logPath: `/tmp/agent-ts-test-${crypto.randomUUID()}.jsonl` },
	});
	return { result, game, clock, requests, lines: logLines(result.entries) };
}

const resultTexts = (result: RunResult) =>
	result.entries.flatMap((e) => (e.model ?? []).flatMap((m) => (m.role === "toolResult" ? m.content.filter((b) => b.type === "text").map((b) => b.text) : [])));

describe("the episode loop", () => {
	test("act sends bounded controls and done ends the episode as reached", async () => {
		const { result, game, lines } = await play([forward(500), act("turn_left", { turn_deg: 45 }), forward(250), done]);
		expect(result.outcome).toBe("reached");
		expect(game.actions).toEqual([
			{ release_all: true, hold: ["forward"], hold_ms: 500 },
			{ release_all: true, look: { yaw_deg: -45 } },
			{ release_all: true, hold: ["forward"], hold_ms: 250 },
		]);
		expect(game.inputs.at(-1)).toEqual({ release_all: true });
		expect(lines.map((l) => [l.control, l.amount])).toEqual([["forward", 500], ["turn_left", 45], ["forward", 250], ["done", null]]);
		expect(result.state.step).toBe(4);
	});

	test("every request carries at most the two newest frames", async () => {
		const { requests } = await play([forward(), forward(), forward(), forward(), forward(), done]);
		expect(requests.length).toBe(6);
		expect(Math.max(...requests.map((r) => r.images))).toBe(2);
		expect(requests.map((r) => r.images)).toEqual([1, 2, 2, 2, 2, 2]);
		expect(requests.at(-1)!.messages).toBeGreaterThan(requests[0]!.messages);
	});

	test("the stored transcript keeps every frame", async () => {
		const { result } = await play([forward(), forward(), forward(), done]);
		const stored = result.entries.flatMap((e) => e.model ?? []).reduce((n, m) => n + imagesIn([m]), 0);
		expect(stored).toBe(4);
	});

	test("the log lines have exactly the keys the Python logs have", async () => {
		const { lines } = await play([forward(), done]);
		for (const line of lines) expect(Object.keys(line).sort()).toEqual([...LOG_KEYS].sort());
		expect(lines[0]!.usage).toMatchObject({ input_tokens: expect.any(Number), output_tokens: expect.any(Number) });
		expect(lines[0]!.frame_id).toBe(1);
		expect(lines[0]!.frame_age_ms).toBe(20);
	});

	test("a decision that comes too late is dropped, not sent, and answered with a fresh frame", async () => {
		const { game, lines, result } = await play([forward(), forward(), done], { beforeStep: (n, clock) => n === 1 && clock.advance(9000) });
		expect(game.actions).toHaveLength(1);
		expect(lines[1]).toMatchObject({ control: "forward", dropped_stale: true });
		expect(lines[1]!.latency_ms).toBeGreaterThanOrEqual(9000);
		expect(resultTexts(result).some((t) => t.startsWith("Not executed."))).toBe(true);
	});

	test("an action with a missing amount becomes stop and the model is told", async () => {
		const { game, result } = await play([act("forward"), done]);
		expect(game.actions).toEqual([]);
		expect(game.inputs[0]).toEqual({ release_all: true });
		expect(resultTexts(result).some((t) => t.startsWith("Invalid action"))).toBe(true);
	});

	test("an amount outside the fixed set is rejected before the tool runs", async () => {
		const { game, result } = await play([act("forward", { duration_ms: 300 }), forward(), done]);
		expect(game.actions).toHaveLength(1);
		expect(result.outcome).toBe("reached");
		const rejected = logLines(result.entries).filter((line) => line.control === "invalid");
		expect(rejected).toHaveLength(1);
		expect(rejected[0]!.error).not.toBeNull();
	});

	test("a failed send is logged and reported to the model, and the loop goes on", async () => {
		const clock = new ManualClock();
		const game = new FakeGame(clock);
		game.failInput = true;
		const { models, ref } = scriptedModel([forward(), done]);
		const result = await runEpisode({
			storage: new MemoryStorage(),
			models,
			model: ref,
			thinkingLevel: "medium",
			game,
			clock,
			episode: { objective: "x", seconds: 60, maxSteps: 10, logPath: `/tmp/agent-ts-test-${crypto.randomUUID()}.jsonl` },
		});
		const lines = logLines(result.entries);
		expect(lines[0]!.error).toContain("bridge /input 500");
		expect(result.outcome).toBe("reached");
	});

	test("past the deadline the next act sends nothing and the outcome is time", async () => {
		const { result, game, lines } = await play([forward(), forward(), forward()], { seconds: 30, beforeStep: (n, clock) => n === 1 && clock.advance(31_000) });
		expect(result.outcome).toBe("time");
		expect(game.actions).toHaveLength(1);
		expect(lines.at(-1)).toMatchObject({ control: "forward", dropped_stale: false });
	});

	test("the step cap ends the episode as steps", async () => {
		const { result, game } = await play([forward(), forward(), forward(), forward()], { maxSteps: 2 });
		expect(result.outcome).toBe("steps");
		expect(game.actions).toHaveLength(2);
	});

	test("a plain-text reply is nudged back to a tool call", async () => {
		const { result, game } = await play([forward(), { text: "I think I am there." }, done]);
		expect(result.outcome).toBe("reached");
		expect(game.actions).toHaveLength(1);
	});
});
