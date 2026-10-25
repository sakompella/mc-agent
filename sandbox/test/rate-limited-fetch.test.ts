import { describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { createModels } from "@earendil-works/pi-ai";
import { claudeProvider } from "../src/models/claude.ts";
import { RATE_LIMIT_POLICY, type RateLimitHooks, rateLimitedFetch, retryAfterMs } from "../src/models/rate-limit.ts";
import { VirtualClock } from "../src/bridge/clock.ts";
import { inModelCall, type Span, type Trace, tracedFetch } from "../src/models/trace.ts";

/** A refusal as the fake service sends it: the status, and the `Retry-After` seconds when it names one. */
type Refused = { status: 429 | 529; retryAfterS: number | null };

const BOUND_MS = 180_000;

const POLICY = { ...RATE_LIMIT_POLICY, maxPauseMs: BOUND_MS };

/** A virtual clock, a trace on it, and hooks that keep what they were told, each with the time it was told. */
const onVirtualClock = () => {
	const clock = new VirtualClock();
	const spans: Span[] = [];
	const trace: Trace = { now: clock.now, write: (span) => spans.push(span) };
	const told: [string, number][] = [];
	const waits: number[] = [];

	const hooks: RateLimitHooks = {
		onPause: () => told.push(["pause", clock.now()]),
		onWait: ({ waitMs }) => waits.push(waitMs),
		onResume: (pausedMs) => told.push(["resume", pausedMs]),
		onGiveUp: () => told.push(["give-up", clock.now()]),
	};

	const sleep = (ms: number) => clock.sleep(ms);

	return { clock, trace, spans, told, waits, hooks, sleep };
};

/** A service that answers each request with the next of `script`: a refusal, or 200 "ok" for null and once the script has run out. */
const service = (script: readonly (Refused | null)[]) => {
	const bodies: string[] = [];

	const send = Object.assign(
		async (_input: string | URL | Request, init?: RequestInit) => {
			bodies.push(String(init?.body));
			const refused = script[bodies.length - 1] ?? null;

			if (refused === null) return new Response("ok");

			return new Response('{"type":"error","error":{"type":"rate_limit_error"}}', { status: refused.status, headers: refused.retryAfterS === null ? {} : { "retry-after": String(refused.retryAfterS) } });
		},
		{ preconnect: () => undefined },
	);

	return { send, bodies };
};

const ask = (fetch: typeof globalThis.fetch, trace: Trace, body: string, signal?: AbortSignal) => inModelCall(trace, "mind", null, () => fetch("http://model.test", { method: "POST", body, signal }));

const refusedGen = gs.composite((tc): Refused => ({ status: tc.draw(gs.sampledFrom([429, 529] as const)), retryAfterS: tc.draw(gs.oneOf(gs.just(null), gs.integers({ minValue: 0, maxValue: 240 }))) }));

describe("rateLimitedFetch", () => {
	test("early timer wakes neither return a bounded refusal nor leave its pause unfinished, even after the request aborts", async () => {
		for (const aborted of [false, true]) {
			const { clock, trace, told, hooks } = onVirtualClock();
			const { send, bodies } = service([{ status: 529, retryAfterS: 181 }]);
			const abort = new AbortController();

			const sleep = async (ms: number, signal?: AbortSignal) => {
				await clock.sleep(ms > 1 ? ms - 0.5 : ms);
				signal?.throwIfAborted();
			};

			let finished = false;

			const pending = ask(rateLimitedFetch(send, hooks, { policy: POLICY, trace, sleep }), trace, "a", abort.signal)
				.then((response) => response.status, () => "aborted")
				.finally(() => { finished = true; });

			await clock.advance(1);

			if (aborted) abort.abort(new Error("call ended"));
			await clock.advance(BOUND_MS - 1.5);
			expect(told).toEqual([["pause", 0]]);
			expect(finished).toBe(aborted);
			await clock.advance(0.5);
			expect(await pending).toBe(aborted ? "aborted" : 529);
			expect(told).toEqual([["pause", 0], ["give-up", BOUND_MS]]);
			expect(bodies).toEqual(["a"]);
		}
	});

	test("refusals are waited out, Retry-After when named and doubling waits otherwise; the refusal comes back only once the run has been paused for the whole bound", async () => {
		await hegel.testAsync(async (tc) => {
			const refusals = tc.draw(gs.arrays(refusedGen, { maxSize: 10 }));
			const { clock, trace, spans, told, waits, hooks, sleep } = onVirtualClock();
			const { send, bodies } = service(refusals);
			const pending = ask(rateLimitedFetch(send, hooks, { policy: POLICY, trace, sleep }), trace, "same");
			await clock.advance(10 * BOUND_MS);
			const response = await pending;
			const asked = refusals.map((refused, i) => (refused.retryAfterS === null ? Math.min(POLICY.maxWaitMs, POLICY.firstWaitMs * 2 ** i) : refused.retryAfterS * 1000));
			const gaveUp = asked.reduce((sum, ms) => sum + ms, 0) >= BOUND_MS;

			expect(waits.reduce((sum, ms) => sum + ms, 0)).toBe(gaveUp ? BOUND_MS : asked.reduce((sum, ms) => sum + ms, 0));
			expect(waits.every((ms, i) => ms <= asked[i]!)).toBe(true);
			expect(spans.flatMap((s) => (s.span === "rate-limit" ? [s.ms] : []))).toEqual(waits);
			expect(bodies.every((body) => body === "same")).toBe(true);
			expect(told.filter(([what]) => what === "give-up")).toEqual(gaveUp ? [["give-up", BOUND_MS]] : []);
			expect(response.status).toBe(gaveUp ? refusals[bodies.length - 1]!.status : 200);
		});
	});

	test("a Retry-After past the bound waits until the bound, then gives the refusal back without sending the request again", async () => {
		const { clock, trace, told, hooks, sleep } = onVirtualClock();
		const { send, bodies } = service([{ status: 529, retryAfterS: 181 }]);
		const pending = ask(rateLimitedFetch(send, hooks, { policy: POLICY, trace, sleep }), trace, "a");
		await clock.advance(BOUND_MS);
		expect((await pending).status).toBe(529);
		expect(bodies).toEqual(["a"]);
		expect(told).toEqual([["pause", 0], ["give-up", BOUND_MS]]);
	});

	test("refusals that name no wait are given up on at the bound, not when the next doubled wait would pass it", async () => {
		const { clock, trace, told, hooks, sleep } = onVirtualClock();
		const { send } = service(Array.from({ length: 20 }, () => ({ status: 429 as const, retryAfterS: null })));
		const pending = ask(rateLimitedFetch(send, hooks, { policy: POLICY, trace, sleep }), trace, "a");
		await clock.advance(BOUND_MS);
		expect((await pending).status).toBe(429);
		expect(told.at(-1)).toEqual(["give-up", BOUND_MS]);
	});

	test("the bound is the run's paused time in all: separate pauses add up, and an answer between them does not start it again", async () => {
		const { clock, trace, told, hooks, sleep } = onVirtualClock();
		const { send } = service([{ status: 429, retryAfterS: 100 }, null, { status: 429, retryAfterS: 100 }]);
		const fetch = rateLimitedFetch(send, hooks, { policy: POLICY, trace, sleep });
		const first = ask(fetch, trace, "a");
		await clock.advance(100_000);
		expect((await first).status).toBe(200);
		await clock.advance(50_000);
		const second = ask(fetch, trace, "b");
		await clock.advance(BOUND_MS);
		expect((await second).status).toBe(429);
		expect(told).toEqual([["pause", 0], ["resume", 100_000], ["pause", 150_000], ["give-up", 230_000]]);
	});

	test("a pause lasts until its longest wait ends, even when that request was aborted", async () => {
		const { clock, trace, told, hooks, sleep } = onVirtualClock();
		const { send } = service([{ status: 429, retryAfterS: 30 }, { status: 429, retryAfterS: 5 }]);
		const abortable = (ms: number, signal?: AbortSignal) => Promise.race([sleep(ms), new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)))]);
		const fetch = rateLimitedFetch(send, hooks, { policy: POLICY, trace, sleep: abortable });
		const abort = new AbortController();
		const controller = ask(fetch, trace, "instinct", abort.signal).then(() => "answered", () => "aborted");
		const mind = ask(fetch, trace, "mind");
		await clock.advance(1_000);
		abort.abort(new Error("call limit"));
		await clock.advance(60_000);
		expect([await controller, (await mind).status]).toEqual(["aborted", 200]);
		expect(told).toEqual([["pause", 0], ["resume", 30_000]]);
	});

	test("a run paused for the whole bound is given up on at the bound, not resumed, even when every request that paused it was aborted", async () => {
		const { clock, trace, told, hooks, sleep } = onVirtualClock();
		const { send } = service([{ status: 429, retryAfterS: 181 }]);
		const abortable = (ms: number, signal?: AbortSignal) => Promise.race([sleep(ms), new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)))]);
		const fetch = rateLimitedFetch(send, hooks, { policy: POLICY, trace, sleep: abortable });
		const abort = new AbortController();
		const controller = ask(fetch, trace, "movement", abort.signal).then(() => "answered", () => "aborted");
		await clock.advance(1_000);
		abort.abort(new Error("controllers paused"));
		await clock.advance(BOUND_MS);
		expect(await controller).toBe("aborted");
		expect(told).toEqual([["pause", 0], ["give-up", BOUND_MS]]);
		expect((await ask(fetch, trace, "mind")).status).toBe(200);
		expect(told).toHaveLength(2);
	});

	test("an abort ends the wait at once, and the request is not sent again", async () => {
		const { send, bodies } = service([{ status: 429, retryAfterS: 60 }]);
		const abort = new AbortController();
		const pending = rateLimitedFetch(send, { onPause: () => undefined, onWait: () => abort.abort(new Error("turn ended")), onResume: () => undefined, onGiveUp: () => undefined })("http://model.test", { method: "POST", body: "x", signal: abort.signal });
		await expect(pending).rejects.toThrow("turn ended");
		expect(bodies).toHaveLength(1);
	});
});

describe("the mind through a rate-limited fetch", () => {
	test("a 429 is waited out under the mind's call and the turn gets its reply, with the refusal, the wait and the answer each a span", async () => {
		const reply = 'event: message_start\ndata: {"type":"message_start","message":{"id":"m","type":"message","role":"assistant","model":"claude-opus-5-5","content":[],"stop_reason":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\nevent: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';
		let requests = 0;

		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				await request.text();
				requests += 1;

				return requests === 1 ? new Response('{"type":"error","error":{"type":"rate_limit_error"}}', { status: 429, headers: { "retry-after": "0" } }) : new Response(reply, { headers: { "content-type": "text/event-stream" } });
			},
		});

		try {
			const spans: Span[] = [];
			const trace: Trace = { now: () => performance.now(), write: (span) => spans.push(span) };
			const waits: string[] = [];
			const send = rateLimitedFetch(tracedFetch(trace), { onPause: () => undefined, onWait: ({ service }) => waits.push(service), onResume: () => undefined, onGiveUp: () => undefined }, { trace });
			const claude = claudeProvider({ baseUrl: `http://127.0.0.1:${server.port}`, apiKey: "not-a-key" }, trace, undefined, send);
			const models = createModels();
			models.setProvider(claude);
			const answer = await models.streamSimple(claude.getModels()[0]!, { systemPrompt: "Play.", messages: [{ role: "user", content: "go", timestamp: 0 }] }, { maxTokens: 64 }).result();
			expect([answer.stopReason, answer.content]).toEqual(["stop", [{ type: "text", text: "hello" }]]);
			expect(waits).toEqual(["mind"]);
			expect(spans.map((s) => [s.span, s.span === "model" ? s.status : null])).toEqual([["model", 429], ["rate-limit", null], ["model", 200]]);
		} finally {
			void server.stop(true);
		}
	});
});

describe("retryAfterMs", () => {
	test("seconds and HTTP dates are read, anything else is none", () => {
		const now = Date.parse("2026-10-22T20:30:00Z");
		const header = (value: string) => new Headers({ "retry-after": value });
		expect(retryAfterMs(header("7"), now)).toBe(7000);
		expect(retryAfterMs(header("Thu, 22 Oct 2026 20:30:30 GMT"), now)).toBe(30_000);
		expect(retryAfterMs(header("soon"), now)).toBeNull();
		expect(retryAfterMs(new Headers(), now)).toBeNull();
	});
});
