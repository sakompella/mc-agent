import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { type JsonObject, MemoryStorage } from "@earendil-works/pi-durable";
import type { Frame, Game } from "../src/bridge.ts";
import { indexEntry, newManifest, type Manifest, upsertIndex } from "../src/manifest.ts";
import { buildRequest, ModelError, endpointBrain, SONNET_5_5, SONNET_5_5_SUMMARIZED, thinkingFields, type Brain, type ModelRequest } from "../src/model.ts";
import { runEpisode } from "../src/run.ts";
import { type CallRecord, redactRequest, replyMeta, RunLog, restoreRequest } from "../src/runlog.ts";
import { sendSteer } from "../src/steer.ts";
import { DEFAULT_LOOP } from "../src/config.ts";
import { done, FakeGame, FIXTURE_PROMPTS, forward, HeldClock, ManualClock, pngOf, scriptedBrain, until, USAGE } from "./support.ts";

const REPO = join(import.meta.dir, "..", "..");
const lines = <T>(file: string): T[] => readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as T);

const manifestFor = (runId: string): Manifest =>
	newManifest({
		runId,
		label: "test",
		objective: "walk to the gold block",
		nowMs: 1_800_000_000_000,
		repoRoot: REPO,
		argv: ["walk"],
		spec: SONNET_5_5_SUMMARIZED,
		prompts: { dir: join(import.meta.dir, "fixtures", "prompts"), variant: "v01" },
		limits: { seconds: 60, maxSteps: 200 },
		loop: DEFAULT_LOOP,
		context: { scenario: "gold", family: "flat", seed: 7 },
		store: null,
	});

const newRunLog = (clock = new ManualClock()) => {
	const root = mkdtempSync(join(tmpdir(), "agent-ts-runs-"));
	const dir = join(root, "20261010-101500-test");
	return { root, dir, clock, log: new RunLog(dir, manifestFor("20261010-101500-test"), clock.now) };
};

const frame = (id: number, png: Uint8Array): Frame => ({ id, png, ageMsAtFetch: 10, fetchedAtMs: 0 });

describe("frames", () => {
	test("a frame is saved once per content, under its id and hash, and a restarted run knows the files", () => {
		const { dir, log } = newRunLog();
		log.begin(false);
		const a = log.saveFrame(frame(1, pngOf(1)));
		const same = log.saveFrame(frame(2, pngOf(1)));
		const other = log.saveFrame(frame(1, pngOf(2)));
		expect(same.file).toBe(a.file);
		expect(other.file).not.toBe(a.file);
		expect(readdirSync(join(dir, "frames"))).toHaveLength(2);
		expect(Array.from(readFileSync(join(dir, a.file)))).toEqual(Array.from(pngOf(1)));
		const again = new RunLog(dir, manifestFor("x"));
		again.begin(true);
		expect(again.saveFrame(frame(9, pngOf(1))).file).toBe(a.file);
		expect(readdirSync(join(dir, "frames"))).toHaveLength(2);
	});
});

describe("the request as logged", () => {
	test("a logged request has no image bytes, and the frame file and the log give the exact body back", () => {
		fc.assert(
			fc.property(fc.uint8Array({ minLength: 1, maxLength: 300 }), fc.string(), fc.string(), (bytes, objective, owner) => {
				const { dir, log } = newRunLog();
				log.begin(false);
				const image = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, ...bytes]);
				const request = buildRequest(SONNET_5_5_SUMMARIZED, FIXTURE_PROMPTS, { objective, memory: [], owner: [owner], image });
				const ref = log.saveFrame(frame(1, image));
				const logged = redactRequest(request, ref);
				expect(JSON.stringify(logged)).not.toContain(Buffer.from(image).toString("base64"));
				const restored = restoreRequest(logged, (file) => readFileSync(join(dir, file)));
				expect(JSON.stringify(restored)).toBe(JSON.stringify(request));
			}),
			{ numRuns: 40 },
		);
	});

	test("the thinking summary is asked for by display: summarized, in the position the API documents", () => {
		expect(thinkingFields(SONNET_5_5_SUMMARIZED.thinking)).toEqual({ thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "medium" } });
		expect(thinkingFields(SONNET_5_5.thinking)).toEqual({ thinking: { type: "adaptive" }, output_config: { effort: "medium" } });
	});
});

describe("what a reply keeps", () => {
	test("stop reason, model, request id, message id and the thinking summary come out of the raw response", () => {
		const meta = replyMeta({
			status: 200,
			headers: { "request-id": "req_1" },
			body: { id: "msg_1", model: "claude-sonnet-5-5", stop_reason: "end_turn", content: [{ type: "thinking", thinking: " turn left. ", signature: "x" }, { type: "text", text: "{}" }] },
		});
		expect(meta).toEqual({ stopReason: "end_turn", modelId: "claude-sonnet-5-5", requestId: "req_1", messageId: "msg_1", thinkingSummary: "turn left." });
		expect(replyMeta({ status: 200, headers: {}, body: { content: [{ type: "thinking", thinking: "", signature: "x" }] } }).thinkingSummary).toBeNull();
	});

	test("endpointBrain returns the whole response with its headers, and a refusal keeps its status and body", async () => {
		let answer: () => Response = () => new Response("");
		const bodies: string[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: async (request) => {
				bodies.push(await request.text());
				return answer();
			},
		});
		try {
			const brain = endpointBrain("fake-endpoint-key", `http://127.0.0.1:${server.port}`);
			const request: ModelRequest = buildRequest(SONNET_5_5_SUMMARIZED, FIXTURE_PROMPTS, { objective: "o", memory: [], owner: [], image: pngOf(1) });
			answer = () =>
				Response.json({ id: "msg_9", model: "m", stop_reason: "end_turn", content: [{ type: "text", text: "hi" }], usage: { output_tokens: 3 } }, { headers: { "request-id": "req_9", "set-cookie": "a=b" } });
			const reply = await brain(request, AbortSignal.timeout(5000));
			expect(reply.text).toBe("hi");
			expect(reply.response?.headers["request-id"]).toBe("req_9");
			expect(reply.response?.headers["set-cookie"]).toBeUndefined();
			expect(reply.response?.body.id).toBe("msg_9");
			expect(bodies[0]).toBe(JSON.stringify(request));
			answer = () => new Response('{"error":"overloaded"}', { status: 529, headers: { "request-id": "req_x" } });
			const failure = await brain(request, AbortSignal.timeout(5000)).catch((e: unknown) => e);
			expect(failure).toBeInstanceOf(ModelError);
			expect(failure).toMatchObject({ status: 529, body: '{"error":"overloaded"}', headers: { "request-id": "req_x" } });
		} finally {
			server.stop(true);
		}
	});
});

/** A game with the bridge's /stats, which counts how often it was asked. */
class StatsGame extends FakeGame {
	asked = 0;
	async stats() {
		this.asked += 1;
		return { frames: this.asked };
	}
}

async function recordedRun(replies: string[]) {
	const { dir, root, clock, log } = newRunLog();
	const game = new StatsGame(clock);
	game.animated = true;
	const { brain: scripted, requests } = scriptedBrain(replies);
	const brain: Brain = async (request, signal) => {
		const reply = await scripted(request, signal);
		return {
			...reply,
			response: { status: 200, headers: { "request-id": `req_${requests.length}` }, body: { id: `msg_${requests.length}`, model: "claude-sonnet-5-5", stop_reason: "end_turn", content: [{ type: "thinking", thinking: `summary ${requests.length}`, signature: "s" }, { type: "text", text: reply.text }], usage: reply.usage } as JsonObject },
		};
	};
	const result = await runEpisode({
		storage: new MemoryStorage(),
		game,
		clock,
		brain,
		model: SONNET_5_5_SUMMARIZED,
		prompts: FIXTURE_PROMPTS,
		recorder: log,
		episode: { objective: "walk to the gold block", seconds: 600, maxSteps: 200, logPath: join(dir, "steps.jsonl") },
	});
	return { dir, root, game, requests, result };
}

describe("a recorded run", () => {
	test("every call is in calls.jsonl with its whole response, and its request restores to what the model was sent", async () => {
		const { dir, requests, result } = await recordedRun([forward(250), forward(500), done]);
		const calls = lines<CallRecord>(join(dir, "calls.jsonl"));
		expect(calls).toHaveLength(3);
		calls.forEach((call, i) => {
			expect(JSON.stringify(restoreRequest(call.request, (file) => readFileSync(join(dir, file))))).toBe(JSON.stringify(requests[i]));
			expect(call.response?.headers["request-id"]).toBe(`req_${i + 1}`);
			expect(call).toMatchObject({ stop_reason: "end_turn", model_id: "claude-sonnet-5-5", request_id: `req_${i + 1}`, thinking_summary: `summary ${i + 1}`, error: null, timed_out: false, usage: USAGE });
			expect(call.response?.body.content).toHaveLength(2);
			expect(existsSync(join(dir, call.frame.file))).toBe(true);
		});
		const steps = lines<{ call: string; frame_file: string; thinking_summary: string; stop_reason: string; request_id: string }>(join(dir, "steps.jsonl"));
		expect(steps.map((s) => s.call)).toEqual(calls.map((c) => c.call));
		expect(steps.map((s) => s.frame_file)).toEqual(calls.map((c) => c.frame.file));
		expect(steps[2]).toMatchObject({ thinking_summary: "summary 3", stop_reason: "end_turn", request_id: "req_3" });
		expect(result.outcome).toBe("reached");
	});

	test("the manifest, the step phases and the index line of a finished run", async () => {
		const { dir, root } = await recordedRun([forward(250), forward(500), done]);
		const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest;
		expect(manifest).toMatchObject({ status: "finished", outcome: "reached", steps: 3, harness: "agent-ts", label: "test", context: { scenario: "gold", family: "flat", seed: 7 } });
		expect(manifest.prompt.files["system.md"]).toMatch(/^[0-9a-f]{64}$/);
		expect(manifest.model.request_fields.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(manifest.size?.frame_files).toBeGreaterThan(0);
		const steps = lines<{ phases: Record<string, number | null> }>(join(dir, "steps.jsonl"));
		expect(steps[0]!.phases).toMatchObject({ wait_ms: 400, frame_age_at_ask_ms: expect.any(Number) });
		expect(steps[1]!.phases.wait_ms).toBe(650);
		expect(steps[2]!.phases.send_ms).toBeNull();
		const index = lines<Record<string, unknown>>(join(root, "index.jsonl"));
		expect(index).toHaveLength(1);
		expect(index[0]).toMatchObject({ run_id: "20261010-101500-test", outcome: "reached", steps: 3, scenario: "gold", seed: 7, result: null });
		expect(readFileSync(join(dir, "events.jsonl"), "utf8")).toContain('"kind":"ended"');
	});

	test("the bridge's /stats is sampled when the run starts, at the interval, and when it ends", async () => {
		const clock = new HeldClock();
		const dir = mkdtempSync(join(tmpdir(), "agent-ts-stats-"));
		const log = new RunLog(join(dir, "r"), manifestFor("r"), clock.now);
		const game = new StatsGame(clock);
		const { brain } = scriptedBrain([...Array.from({ length: 5 }, () => forward(1000)), done]);
		let finished = false;
		const finishing = runEpisode({ storage: new MemoryStorage(), game, clock, brain, model: SONNET_5_5_SUMMARIZED, prompts: FIXTURE_PROMPTS, recorder: log, bridgeStatsEveryMs: 1000, episode: { objective: "o", seconds: 600, maxSteps: 50, logPath: join(dir, "steps.jsonl") } }).finally(() => (finished = true));
		while (!finished) {
			clock.advance(500);
			await Bun.sleep(30);
		}
		await finishing;
		const samples = lines<{ t: string; stats: { frames: number } }>(join(dir, "r", "bridge_stats.jsonl"));
		expect(samples.length).toBeGreaterThanOrEqual(4);
		expect(game.asked).toBe(samples.length);
		expect(samples[0]!.stats.frames).toBe(1);
	});

	test("an owner message is in the events and in the call that carried it, with its arrival time", async () => {
		const clock = new HeldClock();
		const dir = mkdtempSync(join(tmpdir(), "agent-ts-steer-run-"));
		const log = new RunLog(join(dir, "r"), manifestFor("r"), clock.now);
		const game = new FakeGame(clock);
		const steerFile = join(dir, "episode.steer");
		const { brain, requests } = scriptedBrain([forward(1000), forward(250), done]);
		let finished = false;
		const finishing = runEpisode({ storage: new MemoryStorage(), game, clock, brain, model: SONNET_5_5_SUMMARIZED, prompts: FIXTURE_PROMPTS, recorder: log, steerFile, episode: { objective: "o", seconds: 600, maxSteps: 50, logPath: join(dir, "steps.jsonl") } }).finally(() => (finished = true));
		await until("the pulse to be sent", () => game.actions.length === 1);
		sendSteer(steerFile, "watch the lava");
		await until("the second request", () => requests.length === 2);
		while (!finished) {
			clock.advance(2000);
			await Bun.sleep(20);
		}
		await finishing;
		const calls = lines<CallRecord>(join(dir, "r", "calls.jsonl"));
		expect(calls[0]!.steer).toEqual([]);
		expect(calls[1]!.steer).toHaveLength(1);
		expect(calls[1]!.steer[0]).toMatchObject({ line: "watch the lava", arrived_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });
		const events = lines<{ kind: string; lines?: string[] }>(join(dir, "r", "events.jsonl"));
		expect(events.find((e) => e.kind === "steer")?.lines).toEqual(["watch the lava"]);
	});

	test("a failed call is logged with its status and body, and its step line says why", async () => {
		const { dir, clock, log } = newRunLog();
		const game = new FakeGame(clock);
		game.animated = true;
		let calls = 0;
		const brain: Brain = async () => {
			calls += 1;
			if (calls === 1) throw new ModelError(529, { "request-id": "req_f" }, '{"error":"overloaded"}');
			return { text: done, usage: USAGE };
		};
		await runEpisode({ storage: new MemoryStorage(), game, clock, brain, model: SONNET_5_5_SUMMARIZED, prompts: FIXTURE_PROMPTS, recorder: log, episode: { objective: "o", seconds: 60, maxSteps: 10, logPath: join(dir, "steps.jsonl") } });
		const recorded = lines<CallRecord>(join(dir, "calls.jsonl"));
		expect(recorded[0]).toMatchObject({ response: null, request_id: "req_f", error: { name: "ModelError", status: 529, body: '{"error":"overloaded"}' } });
		expect(recorded[1]!.error).toBeNull();
	});

	test("a reply that does not parse says so in parse_error", async () => {
		const { dir } = await recordedRun(["fly away", done]);
		const steps = lines<{ parse_error: string | null; reason: string }>(join(dir, "steps.jsonl"));
		expect(steps[0]).toMatchObject({ parse_error: "unparsable reply", reason: "unparsable reply: fly away" });
		expect(steps[1]!.parse_error).toBeNull();
	});
});

describe("the index", () => {
	test("a run is appended once, then replaced, and the line of a manifest is the one the Python side builds", () => {
		const fixtures = join(REPO, "tools", "fixtures");
		const manifest = JSON.parse(readFileSync(join(fixtures, "manifest.json"), "utf8")) as Manifest;
		const expected = JSON.parse(readFileSync(join(fixtures, "index_entry.json"), "utf8")) as Record<string, unknown>;
		expect(indexEntry(manifest)).toEqual(expected as never);
		const root = mkdtempSync(join(tmpdir(), "agent-ts-index-"));
		const index = join(root, "index.jsonl");
		upsertIndex(index, indexEntry(manifest));
		upsertIndex(index, { ...indexEntry(manifest), run_id: "other" });
		const withResult = lines<Record<string, unknown>>(index).map((l) => (l.run_id === manifest.run_id ? { ...l, result: { deaths: 0 } } : l));
		Bun.write(index, withResult.map((l) => `${JSON.stringify(l)}\n`).join(""));
		upsertIndex(index, { ...indexEntry(manifest), steps: 99 });
		const after = lines<Record<string, unknown>>(index);
		expect(after.map((l) => l.run_id)).toEqual([manifest.run_id, "other"]);
		expect(after[0]).toMatchObject({ steps: 99, result: { deaths: 0 } });
	});
});
