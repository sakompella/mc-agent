import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { LogLine } from "../src/episode.ts";
import { type Brain, SONNET_5_5 } from "../src/model.ts";
import { runEpisode } from "../src/run.ts";
import { sendSteer } from "../src/steer.ts";
import { done, FakeGame, FIXTURE_PROMPTS, forward, HeldClock, ManualClock, reply, scriptedBrain, turn, until, userText, USAGE } from "./support.ts";
import { EXTRA_LOG_KEYS, LOG_KEYS } from "./python-log-keys.ts";

type Setup = { seconds?: number; maxSteps?: number; steerFile?: string; onRequest?: Parameters<typeof scriptedBrain>[1] };

const episode = (setup: Setup) => ({ objective: "walk to the gold block", seconds: setup.seconds ?? 60, maxSteps: setup.maxSteps ?? 200, logPath: `/tmp/agent-ts-test-${crypto.randomUUID()}.jsonl` });

const run = (brain: Brain, game: FakeGame, clock: ManualClock | HeldClock, setup: Setup) =>
	runEpisode({ storage: new MemoryStorage(), game, clock, brain, model: SONNET_5_5, prompts: FIXTURE_PROMPTS, steerFile: setup.steerFile, episode: episode(setup) });

async function play(replies: readonly string[], setup: Setup = {}) {
	const clock = new ManualClock();
	const game = new FakeGame(clock);
	const { brain, requests } = scriptedBrain(replies, (request, call) => setup.onRequest?.(request, call));
	const result = await run(brain, game, clock, setup);
	return { result, game, clock, requests, lines: result.state.lines };
}

describe("the episode loop", () => {
	test("each reply is one bounded control, and done ends the episode as reached", async () => {
		const { result, game, lines } = await play([forward(500), turn(45), forward(250), done]);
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

	test("every request is one user turn with one frame, the objective and the last 5 steps, whatever came before", async () => {
		const { requests } = await play([...Array.from({ length: 8 }, (_, i) => reply("forward", { duration_ms: 250, reason: `reason${i}` })), done]);
		expect(requests).toHaveLength(9);
		for (const request of requests) {
			expect(Object.keys(request)).toEqual(["model", "max_tokens", "system", "thinking", "output_config", "messages"]);
			expect(request.system).toBe(FIXTURE_PROMPTS.system);
			expect(request.messages).toHaveLength(1);
			expect(request.messages[0]!.content.map((b) => b.type)).toEqual(["image", "text"]);
			expect(userText(request)).toStartWith("Objective: walk to the gold block\nYour last steps, oldest first:\n");
			expect(userText(request)).toEndWith("\nChoose the next control.");
		}
		expect(userText(requests[0]!)).toContain("(none yet)");
		expect(userText(requests[8]!).split("\n").slice(2, -1)).toEqual([3, 4, 5, 6, 7].map((i, k) => `${k + 1}. forward 250 - reason${i}`));
	});

	test("the frame in a request is the frame the player sees after the pulse, not an older one", async () => {
		const { requests } = await play([forward(), forward(), done]);
		const png = (i: number) => (requests[i]!.messages[0]!.content[0] as { source: { data: string } }).source.data;
		expect(new Set(requests.map((_, i) => png(i))).size).toBe(3);
	});

	test("the log lines have the keys of the Python logs, plus the thinking tokens and the step", async () => {
		const { lines } = await play([forward(), done]);
		for (const line of lines) expect(Object.keys(line).sort()).toEqual([...LOG_KEYS, ...EXTRA_LOG_KEYS].sort());
		expect(lines[0]).toMatchObject({ usage: USAGE, thinking_tokens: 245, frame_id: 1, frame_age_ms: 20, error: null, step: 1 });
	});

	test("a decision that takes over 8 s is not sent and not remembered, and the next one starts at once", async () => {
		const clock = new ManualClock();
		const game = new FakeGame(clock);
		game.animated = true;
		const { brain, requests } = scriptedBrain([forward(), forward(), done], (_, call) => {
			if (call === 1) clock.advance(9000);
		});
		const result = await run(brain, game, clock, {});
		expect(game.actions).toHaveLength(1);
		expect(result.state.lines[1]).toMatchObject({ control: "forward", dropped_stale: true });
		expect(result.state.lines[1]!.latency_ms).toBeGreaterThanOrEqual(9000);
		expect(requests).toHaveLength(3);
		expect(userText(requests[2]!).split("\n")[2]).toBe("1. forward 250 - test");
		expect(userText(requests[2]!).split("\n")).toHaveLength(4);
	});

	test("a failed model call sends stop, is logged with its error, and is not remembered", async () => {
		const clock = new ManualClock();
		const game = new FakeGame(clock);
		let calls = 0;
		const requests: string[] = [];
		const brain: Brain = async (request) => {
			requests.push(userText(request));
			calls += 1;
			if (calls === 2) throw new Error("HTTP 500: boom");
			return { text: calls === 1 ? forward() : done, usage: USAGE };
		};
		const result = await run(brain, game, clock, {});
		expect(result.outcome).toBe("reached");
		expect(result.state.lines.map((l) => l.error)).toEqual([null, "Error: HTTP 500: boom", null]);
		expect(result.state.lines[1]).toMatchObject({ control: "stop", reason: "", usage: null, thinking_tokens: null });
		expect(game.inputs.slice(0, 2)).toEqual([{ release_all: true, hold: ["forward"], hold_ms: 250 }, { release_all: true }]);
		expect(requests[1]).toContain("1. forward 250 - test");
		expect(requests[2]).toBe(requests[1]);
	});

	test("an invalid reply becomes a stop that is sent and remembered, as in v0.1", async () => {
		const { game, lines, requests } = await play(["fly away", done]);
		expect(lines[0]).toMatchObject({ control: "stop", reason: "unparsable reply: fly away", error: null });
		expect(game.inputs[0]).toEqual({ release_all: true });
		expect(userText(requests[1]!)).toContain("1. stop  - unparsable reply: fly away");
	});

	test("a failed send is written into the line of its step, and the loop goes on", async () => {
		const clock = new ManualClock();
		const game = new FakeGame(clock);
		game.failInput = true;
		game.animated = true;
		const { brain } = scriptedBrain([forward(), done]);
		const result = await run(brain, game, clock, { maxSteps: 10 });
		expect(result.state.lines[0]!.error).toContain("bridge /input 500");
		expect(result.outcome).toBe("reached");
	});

	test("past the deadline nothing more is sent and the outcome is time", async () => {
		const clock = new ManualClock();
		const game = new FakeGame(clock);
		const { brain } = scriptedBrain([forward(), forward(), forward()], (_, call) => {
			if (call === 1) clock.advance(31_000);
		});
		const result = await run(brain, game, clock, { seconds: 30 });
		expect(result.outcome).toBe("time");
		expect(game.actions).toHaveLength(1);
	});

	test("the step cap ends the episode as steps", async () => {
		const { result, game, requests } = await play([forward(), forward(), forward(), forward()], { maxSteps: 2 });
		expect(result.outcome).toBe("steps");
		expect(game.actions).toHaveLength(2);
		expect(requests).toHaveLength(2);
	});
});

/** Runs an episode on a clock that stands still, so a pulse stays in flight until the test lets it finish. */
function startHeld(replies: readonly string[], onRequest?: Setup["onRequest"]) {
	const clock = new HeldClock();
	const game = new FakeGame(clock);
	const steerFile = join(mkdtempSync(join(tmpdir(), "agent-ts-steer-")), "episode.steer");
	const { brain, requests } = scriptedBrain(replies, onRequest);
	let finished = false;
	const finishing = run(brain, game, clock, { seconds: 600, steerFile }).finally(() => (finished = true));
	const letPulsesFinish = async () => {
		while (!finished) {
			clock.advance(2000);
			await Bun.sleep(20);
		}
	};
	return { game, steerFile, requests, run: finishing, letPulsesFinish };
}

describe("nothing blocks, and the request stays v0.1's", () => {
	test("without steering the next decision waits for the pulse and its settle time", async () => {
		const t = startHeld([forward(1000), done]);
		await until("the pulse to be sent", () => t.game.actions.length === 1);
		await Bun.sleep(150);
		expect(t.requests).toHaveLength(1);
		await t.letPulsesFinish();
		expect((await t.run).outcome).toBe("reached");
		expect(t.requests).toHaveLength(2);
	});

	test("a steering line starts a decision at once: its text joins that step, the running pulse is released", async () => {
		const t = startHeld([forward(1000), reply("stop"), done]);
		await until("the pulse to be sent", () => t.game.actions.length === 1);
		sendSteer(t.steerFile, "look out for the lava on the left");
		await until("the second request", () => t.requests.length === 2);
		expect(t.game.inputs.at(-1)).toEqual({ release_all: true });
		const text = userText(t.requests[1]!);
		expect(text).toStartWith("Objective: walk to the gold block\nYour last steps, oldest first:\n1. forward 1000 - test\nChoose the next control.");
		expect(text).toEndWith("\nMessage from the owner: look out for the lava on the left");
		expect(t.requests[1]!.messages).toHaveLength(1);
		await t.letPulsesFinish();
		const result = await t.run;
		expect(result.outcome).toBe("reached");
		expect(t.requests).toHaveLength(3);
		expect(userText(t.requests[2]!)).not.toContain("Message from the owner");
	});

	test("the pulse that was released never starts another decision", async () => {
		const t = startHeld([forward(250), done]);
		await until("the pulse to be sent", () => t.game.actions.length === 1);
		sendSteer(t.steerFile, "hi");
		await until("the second request", () => t.requests.length === 2);
		await t.letPulsesFinish();
		await t.run;
		expect(t.requests).toHaveLength(2);
	});

	test("a line that starts with objective: replaces the objective in every later request", async () => {
		const t = startHeld([forward(500), forward(250), done]);
		await until("the pulse to be sent", () => t.game.actions.length === 1);
		sendSteer(t.steerFile, "objective: stand on the stone");
		await until("the second request", () => t.requests.length === 2);
		expect(userText(t.requests[1]!)).toStartWith("Objective: stand on the stone\n");
		expect(userText(t.requests[1]!)).toEndWith("New objective from the owner: stand on the stone");
		await t.letPulsesFinish();
		await t.run;
		expect(userText(t.requests[2]!)).toStartWith("Objective: stand on the stone\n");
	});

	test("a reply that was in flight when the owner spoke is not sent", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const t = startHeld([forward(500), turn(15), done], async (_, call) => {
			if (call === 0) await gate;
		});
		await until("the first request", () => t.requests.length === 1);
		sendSteer(t.steerFile, "go slowly");
		await until("the second request", () => t.requests.length === 2);
		release();
		await until("the second reply to be sent", () => t.game.actions.length === 1);
		await Bun.sleep(50);
		await t.letPulsesFinish();
		const result = await t.run;
		expect(result.outcome).toBe("reached");
		expect(t.game.actions).toEqual([{ release_all: true, look: { yaw_deg: -15 } }]);
		const superseded = result.state.lines.filter((l: LogLine) => l.superseded);
		expect(superseded).toHaveLength(1);
		expect(superseded[0]).toMatchObject({ control: "forward", dropped_stale: true });
		expect(userText(t.requests[1]!)).toEndWith("Message from the owner: go slowly");
		expect(userText(t.requests[1]!)).toContain("(none yet)");
	});

	test("done ends the episode and releases the keys", async () => {
		const t = startHeld([forward(1000), done]);
		await until("the pulse to be sent", () => t.game.actions.length === 1);
		sendSteer(t.steerFile, "you are there");
		const result = await t.run;
		expect(result.outcome).toBe("reached");
		expect(t.game.inputs.at(-1)).toEqual({ release_all: true });
	});
});
