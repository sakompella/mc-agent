import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { Action } from "../src/controls.ts";
import { logLines } from "../src/log.ts";
import { createEndpointModels, SONNET_5_5 } from "../src/model.ts";
import { loadPrompts, stepText } from "../src/prompt.ts";
import { runEpisode } from "../src/run.ts";
import { type EndpointAnswer, type EndpointRequest, startFakeEndpoint } from "./fake-endpoint.ts";
import { FakeGame, ManualClock } from "./support.ts";
import { LOG_KEYS } from "./python-log-keys.ts";

const prompts = loadPrompts();
const say = (control: string, extra: Record<string, unknown> = {}): EndpointAnswer => ({ text: JSON.stringify({ control, reason: `why ${control}`, ...extra }) });

let stop = () => {};
afterEach(() => stop());

/** Plays an episode against a fake endpoint. `answers[n]` answers the n-th call, and the last one repeats. */
async function play(answers: EndpointAnswer[], limitMs = 8000) {
	const endpoint = startFakeEndpoint((_request, n) => answers[Math.min(n - 1, answers.length - 1)]!);
	stop = endpoint.stop;
	const clock = new ManualClock();
	const game = new FakeGame(clock);
	const { models, ref } = createEndpointModels(SONNET_5_5, "test-key", prompts, endpoint.url, limitMs);
	const result = await runEpisode({
		storage: new MemoryStorage(),
		models,
		model: ref,
		thinkingLevel: "medium",
		game,
		clock,
		episode: { objective: "walk to the gold block", seconds: 600, maxSteps: 50, logPath: `/tmp/agent-ts-test-${crypto.randomUUID()}.jsonl` },
	});
	return { result, game, requests: endpoint.requests, lines: logLines(result.entries) };
}

const userText = (request: EndpointRequest) => request.body.messages[0].content[1].text as string;
const forward = (ms = 250) => say("forward", { duration_ms: ms });
const done = say("done");

describe("what the model is sent each step", () => {
	test("one user message with one frame, no tools, no stream, no earlier turns, on every step", async () => {
		const { requests, result } = await play([forward(), forward(), forward(), forward(), forward(), forward(), forward(), done]);
		expect(result.outcome).toBe("reached");
		expect(requests).toHaveLength(8);
		for (const { body, path, headers } of requests) {
			expect(path).toBe("/v1/messages");
			expect(Object.keys(body).sort()).toEqual(["max_tokens", "messages", "model", "output_config", "system", "thinking"]);
			expect(body).toMatchObject({ model: "claude-sonnet-5-5", max_tokens: 1024, thinking: { type: "adaptive" }, output_config: { effort: "medium" }, system: prompts.system });
			expect(body.messages).toHaveLength(1);
			expect(body.messages[0].role).toBe("user");
			expect(body.messages[0].content.map((b: { type: string }) => b.type)).toEqual(["image", "text"]);
			expect(headers["x-api-key"]).toBe("test-key");
			expect(headers["anthropic-version"]).toBe("2023-06-01");
		}
	});

	test("the objective is in every request and the memory is the last five steps as control - reason lines", async () => {
		const { requests } = await play([forward(500), say("turn_left", { turn_deg: 15 }), forward(), forward(), forward(), forward(), forward(1000), done]);
		const step = (memory: Action[]) => stepText(prompts.step, "walk to the gold block", memory);
		const ran = (control: string, amount: number | null): Action => ({ control, amount, reason: `why ${control}` }) as Action;
		expect(userText(requests[0]!)).toBe(step([]));
		expect(userText(requests[2]!)).toBe(step([ran("forward", 500), ran("turn_left", 15)]));
		expect(userText(requests[7]!)).toBe(step([ran("forward", 250), ran("forward", 250), ran("forward", 250), ran("forward", 250), ran("forward", 1000)]));
		expect(userText(requests[7]!)).toContain("5. forward 1000 - why forward");
	});

	test("each request carries the frame the player sees now", async () => {
		const { requests } = await play([forward(), forward(), done]);
		const frames = requests.map((r) => r.body.messages[0].content[0].source.data);
		expect(new Set(frames).size).toBe(3);
	});
});

describe("what the model's reply does", () => {
	test("a reply is exactly one action, and the pulse body is the one Python sends", async () => {
		const { game } = await play([forward(500), say("turn_left", { turn_deg: 45 }), say("respawn"), done]);
		expect(game.actions).toEqual([{ release_all: true, hold: ["forward"], hold_ms: 500 }, { release_all: true, look: { yaw_deg: -45 } }, { release_all: true, tap: ["respawn"] }]);
	});

	test("an unparsable reply becomes stop and counts as a step in the memory", async () => {
		const { requests, lines, game } = await play([{ text: "I would go forward." }, done]);
		expect(game.actions).toEqual([]);
		expect(lines[0]).toMatchObject({ control: "stop", error: null });
		expect(lines[0]!.reason).toBe("unparsable reply: I would go forward.");
		expect(userText(requests[1]!)).toContain("1. stop  - unparsable reply: I would go forward.");
	});

	test("a failed call is a stop with the error, and it is not in the memory", async () => {
		const { requests, lines, game, result } = await play([{ status: 500 }, forward(), done]);
		expect(result.outcome).toBe("reached");
		expect(lines[0]).toMatchObject({ control: "stop", amount: null, reason: "", usage: null });
		expect(lines[0]!.error).toContain("500");
		expect(game.inputs[0]).toEqual({ release_all: true });
		expect(userText(requests[1]!)).toBe(stepText(prompts.step, "walk to the gold block", []));
	});

	test("a call over the limit is a timeout error and a stop", async () => {
		const { lines, requests } = await play([{ delayMs: 400 }, done], 100);
		expect(lines[0]).toMatchObject({ control: "stop", timeout: true });
		expect(lines[0]!.error).toStartWith("timeout");
		expect(requests.length).toBeGreaterThanOrEqual(2);
	});

	test("the log has the Python keys and the thinking tokens of every call", async () => {
		const { lines } = await play([forward(), done]);
		for (const line of lines) expect(Object.keys(line).sort()).toEqual([...LOG_KEYS].sort());
		expect(lines[0]!.usage).toEqual({
			input_tokens: 100,
			output_tokens: 50,
			cache_read_input_tokens: 0,
			cache_creation_input_tokens: 0,
			output_tokens_details: { thinking_tokens: 30 },
		});
	});
});
