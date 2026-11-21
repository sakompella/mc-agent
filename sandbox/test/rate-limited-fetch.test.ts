import { describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { RATE_LIMIT_POLICY, type RateLimitHooks, rateLimitedFetch, retryAfterMs } from "../src/models/rate-limit.ts";
import { VirtualClock } from "./sim/virtual-clock.ts";
import { inModelCall } from "../src/models/service.ts";

/** A refusal as the fake service sends it: the status, and the `Retry-After` seconds when it names one. */
type Refused = { status: 429 | 529; retryAfterS: number | null };

const BOUND_MS = 180_000;

const POLICY = { ...RATE_LIMIT_POLICY, maxPauseMs: BOUND_MS };

/** A virtual clock, and hooks that keep what they were told, each with the time it was told. */
const onVirtualClock = () => {
	const clock = new VirtualClock();
	const told: [string, number][] = [];
	const waits: number[] = [];

	const hooks: RateLimitHooks = {
		onPause: () => told.push(["pause", clock.now()]),
		onWait: ({ waitMs }) => waits.push(waitMs),
		onResume: (pausedMs) => told.push(["resume", pausedMs]),
		onError: () => undefined,
		onGiveUp: () => told.push(["give-up", clock.now()]),
	};

	const sleep = (ms: number) => clock.sleep(ms);

	return { clock, now: clock.now, told, waits, hooks, sleep };
};

/** A service that answers each request with the next of `script`: a refusal, or 200 "ok" for null and once the script has run out. */
const service = (script: readonly (Refused | null)[]) => {
	const bodies: string[] = [];

	const send = Object.assign(
		async (_input: string | URL | Request, init?: RequestInit) => {
			bodies.push(String(init?.body));
			const refused = script[bodies.length - 1] ?? null;

			if (refused === null) return new Response("ok");

			return new Response('{"type":"error","error":{"type":"rate_limit_error"}}', {
				status: refused.status,
				headers: refused.retryAfterS === null ? {} : { "retry-after": String(refused.retryAfterS) },
			});
		},
		{ preconnect: () => undefined },
	);

	return { send, bodies };
};

const ask = (fetch: typeof globalThis.fetch, body: string, signal?: AbortSignal) => inModelCall("main-loop", () => fetch("http://model.test", { method: "POST", body, signal }));

const refusedGen = gs.composite((tc): Refused => ({
	status: tc.draw(gs.sampledFrom([429, 529] as const)),
	retryAfterS: tc.draw(gs.oneOf(gs.just(null), gs.integers({ minValue: 0, maxValue: 240 }))),
}));

describe("rateLimitedFetch", () => {
	test("early timer wakes neither return a bounded refusal nor leave its pause unfinished, even after the request aborts", async () => {
		for (const aborted of [false, true]) {
			const { clock, now, told, hooks } = onVirtualClock();
			const { send, bodies } = service([{ status: 529, retryAfterS: 181 }]);
			const abort = new AbortController();

			const sleep = async (ms: number, signal?: AbortSignal) => {
				await clock.sleep(ms > 1 ? ms - 0.5 : ms);
				signal?.throwIfAborted();
			};

			let finished = false;

			const pending = ask(rateLimitedFetch(send, hooks, { policy: POLICY, now, sleep }), "a", abort.signal)
				.then(
					(response) => response.status,
					() => "aborted",
				)
				.finally(() => {
					finished = true;
				});

			await clock.advance(1);

			if (aborted) abort.abort(new Error("call ended"));
			await clock.advance(BOUND_MS - 1.5);
			expect(told).toEqual([["pause", 0]]);
			expect(finished).toBe(aborted);
			await clock.advance(0.5);
			expect(await pending).toBe(aborted ? "aborted" : 529);
			expect(told).toEqual([
				["pause", 0],
				["give-up", BOUND_MS],
			]);
			expect(bodies).toEqual(["a"]);
		}
	});

	test("refusals are waited out, Retry-After when named and doubling waits otherwise; the refusal comes back only once the run has been paused for the whole bound", async () => {
		await hegel.testAsync(async (tc) => {
			const refusals = tc.draw(gs.arrays(refusedGen, { maxSize: 10 }));
			const { clock, now, told, waits, hooks, sleep } = onVirtualClock();
			const { send, bodies } = service(refusals);
			const pending = ask(rateLimitedFetch(send, hooks, { policy: POLICY, now, sleep }), "same");
			await clock.advance(10 * BOUND_MS);
			const response = await pending;
			const asked = refusals.map((refused, i) => (refused.retryAfterS === null ? Math.min(POLICY.maxWaitMs, POLICY.firstWaitMs * 2 ** i) : refused.retryAfterS * 1000));
			const gaveUp = asked.reduce((sum, ms) => sum + ms, 0) >= BOUND_MS;

			expect(waits.reduce((sum, ms) => sum + ms, 0)).toBe(gaveUp ? BOUND_MS : asked.reduce((sum, ms) => sum + ms, 0));
			expect(waits.every((ms, i) => ms <= asked[i]!)).toBe(true);
			expect(bodies.every((body) => body === "same")).toBe(true);
			expect(told.filter(([what]) => what === "give-up")).toEqual(gaveUp ? [["give-up", BOUND_MS]] : []);
			expect(response.status).toBe(gaveUp ? refusals[bodies.length - 1]!.status : 200);
		});
	});

	test("a Retry-After past the bound waits until the bound, then gives the refusal back without sending the request again", async () => {
		const { clock, now, told, hooks, sleep } = onVirtualClock();
		const { send, bodies } = service([{ status: 529, retryAfterS: 181 }]);
		const pending = ask(rateLimitedFetch(send, hooks, { policy: POLICY, now, sleep }), "a");
		await clock.advance(BOUND_MS);
		expect((await pending).status).toBe(529);
		expect(bodies).toEqual(["a"]);
		expect(told).toEqual([
			["pause", 0],
			["give-up", BOUND_MS],
		]);
	});

	test("refusals that name no wait are given up on at the bound, not when the next doubled wait would pass it", async () => {
		const { clock, now, told, hooks, sleep } = onVirtualClock();
		const { send } = service(Array.from({ length: 20 }, () => ({ status: 429 as const, retryAfterS: null })));
		const pending = ask(rateLimitedFetch(send, hooks, { policy: POLICY, now, sleep }), "a");
		await clock.advance(BOUND_MS);
		expect((await pending).status).toBe(429);
		expect(told.at(-1)).toEqual(["give-up", BOUND_MS]);
	});

	test("the bound is the run's paused time in all: separate pauses add up, and an answer between them does not start it again", async () => {
		const { clock, now, told, hooks, sleep } = onVirtualClock();
		const { send } = service([{ status: 429, retryAfterS: 100 }, null, { status: 429, retryAfterS: 100 }]);
		const fetch = rateLimitedFetch(send, hooks, { policy: POLICY, now, sleep });
		const first = ask(fetch, "a");
		await clock.advance(100_000);
		expect((await first).status).toBe(200);
		await clock.advance(50_000);
		const second = ask(fetch, "b");
		await clock.advance(BOUND_MS);
		expect((await second).status).toBe(429);
		expect(told).toEqual([
			["pause", 0],
			["resume", 100_000],
			["pause", 150_000],
			["give-up", 230_000],
		]);
	});

	test("a pause lasts until its longest wait ends, even when that request was aborted", async () => {
		const { clock, now, told, hooks, sleep } = onVirtualClock();

		const { send } = service([
			{ status: 429, retryAfterS: 30 },
			{ status: 429, retryAfterS: 5 },
		]);

		const abortable = (ms: number, signal?: AbortSignal) => Promise.race([sleep(ms), new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)))]);
		const fetch = rateLimitedFetch(send, hooks, { policy: POLICY, now, sleep: abortable });
		const abort = new AbortController();

		const aborted = ask(fetch, "a", abort.signal).then(
			() => "answered",
			() => "aborted",
		);

		const answered = ask(fetch, "b");
		await clock.advance(1_000);
		abort.abort(new Error("call limit"));
		await clock.advance(60_000);
		expect([await aborted, (await answered).status]).toEqual(["aborted", 200]);
		expect(told).toEqual([
			["pause", 0],
			["resume", 30_000],
		]);
	});

	test("a run paused for the whole bound is given up on at the bound, not resumed, even when every request that paused it was aborted", async () => {
		const { clock, now, told, hooks, sleep } = onVirtualClock();
		const { send } = service([{ status: 429, retryAfterS: 181 }]);
		const abortable = (ms: number, signal?: AbortSignal) => Promise.race([sleep(ms), new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)))]);
		const fetch = rateLimitedFetch(send, hooks, { policy: POLICY, now, sleep: abortable });
		const abort = new AbortController();

		const aborted = ask(fetch, "a", abort.signal).then(
			() => "answered",
			() => "aborted",
		);

		await clock.advance(1_000);
		abort.abort(new Error("call ended"));
		await clock.advance(BOUND_MS);
		expect(await aborted).toBe("aborted");
		expect(told).toEqual([
			["pause", 0],
			["give-up", BOUND_MS],
		]);
		expect((await ask(fetch, "b")).status).toBe(200);
		expect(told).toHaveLength(2);
	});

	test("an abort ends the wait at once, and the request is not sent again", async () => {
		const { send, bodies } = service([{ status: 429, retryAfterS: 60 }]);
		const abort = new AbortController();

		const pending = rateLimitedFetch(send, {
			onPause: () => undefined,
			onWait: () => abort.abort(new Error("turn ended")),
			onResume: () => undefined,
			onError: () => undefined,
			onGiveUp: () => undefined,
		})("http://model.test", { method: "POST", body: "x", signal: abort.signal });

		await expect(pending).rejects.toThrow("turn ended");
		expect(bodies).toHaveLength(1);
	});
});

describe("the answers the hooks hear", () => {
	const answering = (status: number) =>
		Object.assign(async () => new Response("x".repeat(3000), { status, headers: { "x-ratelimit-remaining-tokens-minute": "0", "retry-after": "1", "content-type": "text/plain" } }), {
			preconnect: () => undefined,
		});

	test("a refusal carries its rate-limit headers and the first 1 KB of its body", async () => {
		const { clock, hooks, sleep } = onVirtualClock();
		const heard: unknown[] = [];
		const fetch = rateLimitedFetch(answering(429), { ...hooks, onWait: (refusal) => heard.push(refusal) }, { policy: POLICY, now: clock.now, sleep });
		const pending = ask(fetch, "a");
		await clock.advance(BOUND_MS);
		await pending;
		expect(heard[0]).toMatchObject({ status: 429, headers: { "x-ratelimit-remaining-tokens-minute": "0", "retry-after": "1" }, body: "x".repeat(1024) });
	});

	test("a 5xx other than 529 goes to the caller as it came and to onError with the same record", async () => {
		const { hooks } = onVirtualClock();
		const heard: unknown[] = [];
		const answer = await ask(rateLimitedFetch(answering(503), { ...hooks, onError: (error) => heard.push(error) }), "a");
		expect((await answer.text()).length).toBe(3000);
		await Bun.sleep(10);
		expect(heard).toEqual([{ service: "main-loop", status: 503, headers: { "x-ratelimit-remaining-tokens-minute": "0", "retry-after": "1" }, body: "x".repeat(1024) }]);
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
