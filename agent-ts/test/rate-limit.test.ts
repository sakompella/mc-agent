import { describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { createModels } from "@earendil-works/pi-ai";
import { claudeProvider } from "../src/claude.ts";
import { RATE_LIMIT_POLICY, type RateLimitHooks, rateLimitedFetch, retryAfterMs } from "../src/rate-limit.ts";
import { inModelCall, type Span, type Trace, tracedFetch } from "../src/trace.ts";

/** A refusal as the fake service sends it: the status, and the `Retry-After` seconds when it names one. */
type Refused = { status: 429 | 529; retryAfterS: number | null };

/** A clock that moves only when the fake sleep waits, a trace on it, and hooks that keep what they were told. */
const onManualClock = () => {
	let now = 0;
	const spans: Span[] = [];
	const trace: Trace = { now: () => now, write: (span) => spans.push(span) };
	const waits: number[] = [];
	const givenUp: number[] = [];
	const hooks: RateLimitHooks = { onWait: ({ waitMs }) => waits.push(waitMs), onGiveUp: ({ limitedForMs }) => givenUp.push(limitedForMs) };
	const sleep = async (ms: number) => void (now += ms);

	return { trace, spans, waits, givenUp, hooks, sleep };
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

const refusedGen = gs.composite((tc): Refused => ({ status: tc.draw(gs.sampledFrom([429, 529] as const)), retryAfterS: tc.draw(gs.oneOf(gs.just(null), gs.integers({ minValue: 0, maxValue: 120 }))) }));

describe("rateLimitedFetch", () => {
	test("refusals are waited out, Retry-After when named and doubling waits otherwise, and the caller gets the answer; past the bound it gets the refusal", async () => {
		await hegel.testAsync(async (tc) => {
			const refusals = tc.draw(gs.arrays(refusedGen, { maxSize: 8 }));
			const { trace, spans, waits, givenUp, hooks, sleep } = onManualClock();
			const { send, bodies } = service(refusals);
			const response = await inModelCall(trace, "mind", null, () => rateLimitedFetch(send, hooks, { trace, sleep })("http://model.test", { method: "POST", body: "same" }));

			const expected: number[] = [];
			let waited = 0;
			let gaveUp = false;

			for (const [i, refused] of refusals.entries()) {
				const wait = refused.retryAfterS === null ? Math.min(RATE_LIMIT_POLICY.maxWaitMs, RATE_LIMIT_POLICY.firstWaitMs * 2 ** i) : refused.retryAfterS * 1000;

				if (waited + wait > RATE_LIMIT_POLICY.giveUpAfterMs) {
					gaveUp = true;
					break;
				}

				expected.push(wait);
				waited += wait;
			}

			expect(waits).toEqual(expected);
			expect(spans.map((s) => (s.span === "rate-limit" ? [s.service, s.ms] : null))).toEqual(expected.map((ms) => ["mind", ms]));
			expect(bodies).toEqual(Array.from({ length: expected.length + 1 }, () => "same"));
			expect(givenUp).toEqual(gaveUp ? [waited] : []);
			expect(response.status).toBe(gaveUp ? refusals[expected.length]!.status : 200);
		});
	});

	test("a service refused for the whole bound is given up on, a new request of it at once, and an answer starts the count again", async () => {
		const { trace, waits, givenUp, hooks, sleep } = onManualClock();
		const { send } = service([{ status: 429, retryAfterS: 180 }, { status: 429, retryAfterS: null }, { status: 429, retryAfterS: null }, null, { status: 529, retryAfterS: null }]);
		const fetch = rateLimitedFetch(send, hooks, { trace, sleep });
		const statuses: number[] = [];

		for (const body of ["a", "b", "c", "d"]) statuses.push((await inModelCall(trace, "mind", null, () => fetch("http://model.test", { method: "POST", body }))).status);

		expect(statuses).toEqual([429, 429, 200, 200]);
		expect(waits).toEqual([180_000, 2_000]);
		expect(givenUp).toEqual([180_000, 180_000]);
	});

	test("each service has its own count: one refused for the whole bound does not end the waits of another", async () => {
		const { trace, waits, givenUp, hooks, sleep } = onManualClock();
		const { send } = service([{ status: 429, retryAfterS: 180 }, { status: 429, retryAfterS: null }, { status: 429, retryAfterS: null }]);
		const fetch = rateLimitedFetch(send, hooks, { trace, sleep });
		const mind = await inModelCall(trace, "mind", null, () => fetch("http://model.test", { method: "POST", body: "a" }));
		const movement = await inModelCall(trace, "movement-careful-sonnet", "f00d", () => fetch("http://model.test", { method: "POST", body: "b" }));
		expect([mind.status, movement.status]).toEqual([429, 200]);
		expect(waits).toEqual([180_000, 2_000]);
		expect(givenUp).toEqual([180_000]);
	});

	test("an abort ends the wait at once, and the request is not sent again", async () => {
		const { send, bodies } = service([{ status: 429, retryAfterS: 60 }]);
		const abort = new AbortController();
		const pending = rateLimitedFetch(send, { onWait: () => abort.abort(new Error("turn ended")), onGiveUp: () => undefined })("http://model.test", { method: "POST", body: "x", signal: abort.signal });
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
			const send = rateLimitedFetch(tracedFetch(trace), { onWait: ({ service }) => waits.push(service), onGiveUp: () => undefined }, { trace });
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
