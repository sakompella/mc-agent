import { afterAll, describe, expect, test } from "bun:test";
import fc from "fast-check";
import type { Message } from "@earendil-works/pi-ai";
import { Bridge, type Clock, type Frame, frameAgeMs, frameFromResponse, type Game, isStale, nextFrame } from "../src/bridge.ts";
import { keepRecentFrames, OMITTED_FRAME } from "../src/context.ts";

const frame = (id: number): Frame => ({ id, png: new Uint8Array([id]), ageMsAtFetch: 10, fetchedAtMs: 1000 });

describe("frame age", () => {
	test("age is the age at fetch plus the time since", () => {
		expect(frameAgeMs(frame(1), 1000)).toBe(10);
		expect(frameAgeMs(frame(1), 4000)).toBe(3010);
	});

	test("stale means strictly older than the limit", () => {
		expect(isStale(frame(1), 1000 + 7990, 8000)).toBe(false);
		expect(isStale(frame(1), 1000 + 7991, 8000)).toBe(true);
	});

	test("age never goes down as the clock moves", () => {
		fc.assert(
			fc.property(fc.nat(60_000), fc.nat(60_000), (a, b) => frameAgeMs(frame(1), 1000 + Math.min(a, b)) <= frameAgeMs(frame(1), 1000 + Math.max(a, b))),
		);
	});

	test("the headers carry the id and the age, and a missing one is an error", () => {
		const ok = frameFromResponse(new Headers({ "X-Frame-Id": "42", "X-Age-Ms": "17.5" }), new Uint8Array([1]), 99);
		expect(ok).toMatchObject({ id: 42, ageMsAtFetch: 17.5, fetchedAtMs: 99 });
		expect(() => frameFromResponse(new Headers(), new Uint8Array(), 0)).toThrow();
	});
});

describe("nextFrame", () => {
	const manualClock = (): Clock & { t: number } => {
		const clock = { t: 0, now: () => clock.t, sleep: async (ms: number) => void (clock.t += ms) };
		return clock;
	};
	const gameWith = (frames: (Frame | null)[]): Game => {
		let i = 0;
		return { newestFrame: async () => frames[Math.min(i++, frames.length - 1)] ?? null, sendInput: async () => {} };
	};

	test("skips the frame that was already decided and busy answers", async () => {
		const found = await nextFrame(gameWith([frame(5), null, frame(5), frame(6)]), 5, manualClock(), 1000);
		expect(found?.id).toBe(6);
	});

	test("gives up after the timeout", async () => {
		expect(await nextFrame(gameWith([frame(5)]), 5, manualClock(), 200)).toBeNull();
	});
});

describe("Bridge over HTTP", () => {
	const seen: { path: string; auth: string | null; body: string }[] = [];
	let answer: () => Response = () => new Response("", { status: 503 });
	const server = Bun.serve({
		port: 0,
		fetch: async (request) => {
			seen.push({ path: new URL(request.url).pathname + new URL(request.url).search, auth: request.headers.get("authorization"), body: await request.text() });
			return answer();
		},
	});
	afterAll(() => server.stop(true));
	const bridge = new Bridge(`http://127.0.0.1:${server.port}`, "secret-token");

	test("a busy or empty bridge gives null, a frame gives id and age", async () => {
		answer = () => new Response("", { status: 429 });
		expect(await bridge.newestFrame()).toBeNull();
		answer = () => new Response(new Uint8Array([1, 2, 3]), { headers: { "X-Frame-Id": "7", "X-Age-Ms": "12" } });
		const got = await bridge.newestFrame();
		expect(got).toMatchObject({ id: 7, ageMsAtFetch: 12 });
		expect(Array.from(got!.png)).toEqual([1, 2, 3]);
		expect(seen.at(-1)).toMatchObject({ path: "/frame?format=png&width=640&height=360", auth: "Bearer secret-token" });
	});

	test("input is posted as JSON with the token, and a refusal throws", async () => {
		answer = () => new Response("{}");
		await bridge.sendInput({ release_all: true, hold: ["forward"], hold_ms: 250 });
		expect(seen.at(-1)).toMatchObject({ path: "/input", auth: "Bearer secret-token", body: '{"release_all":true,"hold":["forward"],"hold_ms":250}' });
		answer = () => new Response("no", { status: 403 });
		await expect(bridge.sendInput({ release_all: true })).rejects.toThrow("403");
	});
});

describe("keepRecentFrames", () => {
	const png = { type: "image" as const, data: "AA==", mimeType: "image/png" };
	const user = (n: number): Message => ({ role: "user", content: [{ type: "text", text: `u${n}` }, png], timestamp: n });
	const result = (n: number): Message => ({
		role: "toolResult",
		toolCallId: `c${n}`,
		toolName: "act",
		content: [{ type: "text", text: `r${n}` }, png],
		isError: false,
		timestamp: n,
	});
	const countImages = (messages: readonly Message[]) =>
		messages.reduce((sum, m) => sum + (m.role === "assistant" || typeof m.content === "string" ? 0 : m.content.filter((b) => b.type === "image").length), 0);

	test("keeps only the newest frames as images and leaves their text", () => {
		const out = keepRecentFrames([user(0), result(1), result(2), result(3)], 2);
		expect(countImages(out)).toBe(2);
		const first = out[0]!;
		expect(first.role === "user" && first.content).toEqual([{ type: "text", text: "u0" }, { type: "text", text: OMITTED_FRAME }]);
		expect(out[3]).toEqual(result(3));
	});

	test("never keeps more than asked, never drops a message, never reorders", () => {
		fc.assert(
			fc.property(fc.integer({ min: 0, max: 30 }), fc.integer({ min: 0, max: 4 }), (steps, keep) => {
				const messages = [user(0), ...Array.from({ length: steps }, (_, i) => result(i + 1))];
				const out = keepRecentFrames(messages, keep);
				return countImages(out) === Math.min(keep, messages.length) && out.map((m) => m.timestamp).join() === messages.map((m) => m.timestamp).join();
			}),
		);
	});

	test("a plain-text user message passes through", () => {
		const plain: Message = { role: "user", content: "hi", timestamp: 1 };
		expect(keepRecentFrames([plain], 1)).toEqual([plain]);
	});
});
