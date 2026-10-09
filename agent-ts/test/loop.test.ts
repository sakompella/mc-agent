import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { DEFAULT_LOOP, type LoopConfig } from "../src/config.ts";
import { omittedFrames } from "../src/context.ts";
import { LOG_KEYS } from "./python-log-keys.ts";
import { logLines } from "../src/log.ts";
import { runEpisode, type RunResult } from "../src/run.ts";
import { sendSteer } from "../src/steer.ts";
import { act, describeTranscript, done, FakeGame, forward, HeldClock, imagesIn, ManualClock, scriptedModel, type Turn, until } from "./support.ts";

type Setup = {
	seconds?: number;
	maxSteps?: number;
	loop?: LoopConfig;
	steerFile?: string;
	beforeStep?: (n: number, clock: ManualClock) => void;
};

const episode = (setup: Setup) => ({ objective: "walk to the gold block", seconds: setup.seconds ?? 60, maxSteps: setup.maxSteps ?? 200, logPath: `/tmp/agent-ts-test-${crypto.randomUUID()}.jsonl` });

async function play(turns: readonly Turn[], setup: Setup = {}) {
	const clock = new ManualClock();
	const game = new FakeGame(clock);
	const requests: { images: number; messages: string[] }[] = [];
	let call = 0;
	const { models, ref } = scriptedModel(turns, (context) => {
		setup.beforeStep?.(call++, clock);
		requests.push({ images: imagesIn(context.messages), messages: context.messages.map((m) => JSON.stringify(m)) });
	});
	const result = await runEpisode({
		storage: new MemoryStorage(),
		models,
		model: ref,
		thinkingLevel: "medium",
		game,
		clock,
		loop: setup.loop,
		steerFile: setup.steerFile,
		episode: episode(setup),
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

	test("the transcript is a log of events: the call, its running result at once, then the done event with a frame", async () => {
		const { result } = await play([forward(500), act("turn_left", { turn_deg: 45 }), done]);
		expect(describeTranscript(result.entries)).toEqual([
			"user: Objective: walk to the gold block [img]",
			"call: act",
			"result: running: forward 500, id 1.",
			"user: done: id 1, forward 500. Newest frame attached. [img]",
			"call: act",
			"result: running: turn_left 45, id 2.",
			"user: done: id 2, turn_left 45. Newest frame attached. [img]",
			"call: done",
			"result: Episode ended: you reported the objective reached.",
		]);
	});

	test("the stored transcript keeps every frame", async () => {
		const { result } = await play([forward(), forward(), forward(), done]);
		const stored = result.entries.flatMap((e) => e.model ?? []).reduce((n, m) => n + imagesIn([m]), 0);
		expect(stored).toBe(4);
	});

	test("old frames leave the request in whole batches and the request prefix is otherwise untouched", async () => {
		const loop = { ...DEFAULT_LOOP, frameWindow: { max: 3, batch: 2 } };
		const { requests, result } = await play([...Array.from({ length: 12 }, () => forward()), done], { loop });
		expect(result.outcome).toBe("reached");
		expect(Math.max(...requests.map((r) => r.images))).toBeLessThanOrEqual(3);
		const prefixBroken = requests.flatMap((r, i) => (i > 0 && !requests[i - 1]!.messages.every((m, k) => m === r.messages[k]) ? [i] : []));
		const frames = (i: number) => i + 1;
		const expected = requests.flatMap((_, i) => (i > 0 && omittedFrames(frames(i), loop.frameWindow) !== omittedFrames(frames(i - 1), loop.frameWindow) ? [i] : []));
		expect(prefixBroken).toEqual(expected);
		expect(prefixBroken.length).toBeGreaterThan(0);
		expect(prefixBroken.length).toBeLessThan(requests.length / 2);
	});

	test("the log lines have exactly the keys the Python logs have", async () => {
		const { lines } = await play([forward(), done]);
		for (const line of lines) expect(Object.keys(line).sort()).toEqual([...LOG_KEYS].sort());
		expect(lines[0]!.usage).toMatchObject({ input_tokens: expect.any(Number), output_tokens: expect.any(Number) });
		expect(lines[0]!.frame_id).toBe(1);
		expect(lines[0]!.frame_age_ms).toBe(20);
	});

	test("a decision that comes too late is dropped, not sent, and answered with a fresh frame at once", async () => {
		const { game, lines, result, requests } = await play([forward(), forward(), done], { beforeStep: (n, clock) => n === 1 && clock.advance(9000) });
		expect(game.actions).toHaveLength(1);
		expect(lines[1]).toMatchObject({ control: "forward", dropped_stale: true });
		expect(lines[1]!.latency_ms).toBeGreaterThanOrEqual(9000);
		expect(resultTexts(result).some((t) => t.startsWith("Not executed."))).toBe(true);
		expect(requests).toHaveLength(3);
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

	test("a failed send comes back as a failed event, lands in the log, and the loop goes on", async () => {
		const clock = new ManualClock();
		const game = new FakeGame(clock);
		game.failInput = true;
		const { models, ref } = scriptedModel([forward(), done]);
		const result = await runEpisode({ storage: new MemoryStorage(), models, model: ref, thinkingLevel: "medium", game, clock, episode: episode({ maxSteps: 10 }) });
		expect(describeTranscript(result.entries).some((l) => l.startsWith("user: failed: id 1, forward 250: send Error: bridge /input 500"))).toBe(true);
		expect(logLines(result.entries)[0]!.error).toContain("bridge /input 500");
		expect(result.outcome).toBe("reached");
	});

	test("past the deadline the next act sends nothing and the outcome is time", async () => {
		const { result, game, lines } = await play([forward(), forward(), forward()], { seconds: 30, beforeStep: (n, clock) => n === 1 && clock.advance(31_000) });
		expect(result.outcome).toBe("time");
		expect(game.actions).toHaveLength(1);
		expect(lines.at(-1)).toMatchObject({ control: "forward", dropped_stale: false });
	});

	test("the call that ends the episode writes its own result before everything is aborted", async () => {
		const clock = new ManualClock();
		const game = new FakeGame(clock);
		game.releaseDelayMs = 300;
		const { models, ref } = scriptedModel([forward(), done]);
		const result = await runEpisode({ storage: new MemoryStorage(), models, model: ref, thinkingLevel: "medium", game, clock, episode: episode({}) });
		expect(describeTranscript(result.entries).at(-1)).toBe("result: Episode ended: you reported the objective reached.");
		expect(logLines(result.entries).map((l) => l.control)).toEqual(["forward", "done"]);
	});

	test("the step cap ends the episode as steps", async () => {
		const { result, game } = await play([forward(), forward(), forward(), forward()], { maxSteps: 2 });
		expect(result.outcome).toBe("steps");
		expect(game.actions).toHaveLength(2);
	});

	test("a plain-text reply with nothing running is nudged back to a tool call", async () => {
		const { result, game } = await play([forward(), { text: "I think I am there." }, done]);
		expect(result.outcome).toBe("reached");
		expect(game.actions).toHaveLength(1);
		expect(describeTranscript(result.entries).some((l) => l.startsWith("user: No action is running."))).toBe(true);
	});
});

/** Runs an episode on a clock that stands still, so a pulse stays in flight until the test lets it finish. */
function startHeld(turns: readonly Turn[], onRequest?: () => void | Promise<void>) {
	const clock = new HeldClock();
	const game = new FakeGame(clock);
	const steerFile = join(mkdtempSync(join(tmpdir(), "agent-ts-steer-")), "episode.steer");
	const requests: string[][] = [];
	const { models, ref } = scriptedModel(turns, async (context) => {
		requests.push(describeTranscript([{ id: 0, conversationId: 0, kind: "x", model: context.messages } as never]));
		await onRequest?.();
	});
	const run = runEpisode({ storage: new MemoryStorage(), models, model: ref, thinkingLevel: "medium", game, clock, steerFile, episode: episode({ seconds: 600 }) });
	let finished = false;
	const finishing = run.finally(() => (finished = true));
	/** Lets every pulse in flight finish, however many there are. */
	const letPulsesFinish = async () => {
		while (!finished) {
			clock.advance(2000);
			await Bun.sleep(20);
		}
	};
	return { game, steerFile, requests, run: finishing, letPulsesFinish };
}

describe("nothing blocks", () => {
	test("steering reaches the model while a pulse is still running, with the newest frame", async () => {
		const t = startHeld([forward(1000), { text: "Noted, carrying on." }, done]);
		await until("the first pulse to be sent", () => t.game.actions.length === 1);
		expect(t.requests).toHaveLength(1);
		sendSteer(t.steerFile, "look out for the lava on the left");
		await until("the model to be called again", () => t.requests.length === 2);
		expect(t.requests[1]).toEqual([
			"user: Objective: walk to the gold block [img]",
			"call: act",
			"result: running: forward 1000, id 1.",
			"user: Message from the owner: look out for the lava on the left Newest frame attached. [img]",
		]);
		expect(t.game.actions).toHaveLength(1);
		await t.letPulsesFinish();
		const result = await t.run;
		expect(result.outcome).toBe("reached");
		const text = describeTranscript(result.entries);
		expect(text.filter((l) => l.startsWith("user: No action is running."))).toHaveLength(0);
		expect(text.some((l) => l.startsWith("user: done: id 1, forward 1000."))).toBe(true);
	});

	test("a line that starts with objective: becomes a new objective", async () => {
		const t = startHeld([forward(500), { text: "Understood." }, done]);
		await until("the first pulse to be sent", () => t.game.actions.length === 1);
		sendSteer(t.steerFile, "objective: stand on the stone");
		await until("the model to be called again", () => t.requests.length === 2);
		expect(t.requests[1]!.at(-1)).toStartWith("user: New objective from the owner: stand on the stone");
		await t.letPulsesFinish();
		await t.run;
	});

	test("steering that arrives while the model is thinking is placed after its act, and the run goes on", async () => {
		let steered = false;
		const t = startHeld([forward(500), done], async () => {
			if (steered) return;
			steered = true;
			sendSteer(t.steerFile, "go slowly");
			await Bun.sleep(400);
		});
		await until("the model to be called twice", () => t.requests.length >= 2);
		expect(t.requests[1]!.some((l) => l.startsWith("user: Message from the owner: go slowly"))).toBe(true);
		await t.letPulsesFinish();
		expect((await t.run).outcome).toBe("reached");
	});

	test("a newer act replaces the running one: keys released, the old id never reports", async () => {
		const t = startHeld([forward(1000), act("turn_left", { turn_deg: 45 }), done]);
		await until("the first pulse to be sent", () => t.game.actions.length === 1);
		sendSteer(t.steerFile, "turn instead");
		await until("the second pulse to be sent", () => t.game.actions.length === 2);
		await t.letPulsesFinish();
		const result = await t.run;
		expect(t.game.actions).toEqual([
			{ release_all: true, hold: ["forward"], hold_ms: 1000 },
			{ release_all: true, look: { yaw_deg: -45 } },
		]);
		const text = describeTranscript(result.entries);
		expect(text.some((l) => l.startsWith("result: running: turn_left 45, id 2. It replaced id 1 (forward 1000"))).toBe(true);
		expect(text.some((l) => l.startsWith("user: done: id 1"))).toBe(false);
		expect(text.filter((l) => l.startsWith("user: done: id 2"))).toHaveLength(1);
		expect(result.outcome).toBe("reached");
	});

	test("two acts in one turn: the second replaces the first, and only the second reports", async () => {
		const t = startHeld([{ calls: [forward(1000), act("turn_right", { turn_deg: 15 })] }, done]);
		await until("both calls to be answered", () => t.game.actions.length >= 1);
		await t.letPulsesFinish();
		const result = await t.run;
		const text = describeTranscript(result.entries);
		expect(text.filter((l) => l.startsWith("result: running:"))).toEqual(["result: running: forward 1000, id 1.", expect.stringContaining("turn_right 15, id 2. It replaced id 1")]);
		expect(text.filter((l) => l.startsWith("user: done:"))).toHaveLength(1);
		expect(t.game.actions.at(-1)).toEqual({ release_all: true, look: { yaw_deg: 15 } });
	});

	test("stop cancels a running pulse and reports once", async () => {
		const t = startHeld([forward(1000), act("stop"), done]);
		await until("the first pulse to be sent", () => t.game.actions.length === 1);
		sendSteer(t.steerFile, "stop now");
		await until("stop to be sent", () => t.game.inputs.length >= 2);
		await t.letPulsesFinish();
		const result = await t.run;
		const text = describeTranscript(result.entries);
		expect(text.some((l) => l.startsWith("result: running: stop, id 2. It replaced id 1"))).toBe(true);
		expect(text.some((l) => l.startsWith("user: done: id 1"))).toBe(false);
		expect(t.game.inputs[1]).toEqual({ release_all: true });
	});

	test("done cancels the running pulse and ends the episode", async () => {
		const t = startHeld([forward(1000), done]);
		await until("the first pulse to be sent", () => t.game.actions.length === 1);
		sendSteer(t.steerFile, "you are there");
		const result = await t.run;
		expect(result.outcome).toBe("reached");
		expect(describeTranscript(result.entries).some((l) => l.startsWith("user: done: id 1"))).toBe(false);
		expect(t.game.inputs.at(-1)).toEqual({ release_all: true });
	});
});
