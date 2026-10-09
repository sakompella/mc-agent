import { afterAll, describe, expect, test } from "bun:test";
import fc from "fast-check";
import type { Message } from "@earendil-works/pi-ai";
import { Bridge, type Clock, type Frame, frameAgeMs, frameFromResponse, type Game, isStale, nextFrame } from "../src/bridge.ts";
import { elideOldFrames, OMITTED_FRAME, omittedFrames } from "../src/context.ts";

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

describe("elideOldFrames", () => {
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
	const transcript = (frames: number): Message[] => [user(0), ...Array.from({ length: frames - 1 }, (_, i) => result(i + 1))];
	const countImages = (messages: readonly Message[]) =>
		messages.reduce((sum, m) => sum + (m.role === "assistant" || typeof m.content === "string" ? 0 : m.content.filter((b) => b.type === "image").length), 0);
	const window = { max: 6, batch: 3 };

	test("nothing changes until the window is full", () => {
		expect(elideOldFrames(transcript(6), window)).toEqual(transcript(6));
	});

	test("past the window the oldest frames become text, in whole batches, and the text stays", () => {
		const out = elideOldFrames(transcript(7), window);
		expect(countImages(out)).toBe(4);
		const first = out[0]!;
		expect(first.role === "user" && first.content).toEqual([{ type: "text", text: "u0" }, { type: "text", text: OMITTED_FRAME }]);
		expect(out.at(-1)).toEqual(result(6));
	});

	test("the newest frame is always an image, no message is dropped or reordered, the window holds", () => {
		fc.assert(
			fc.property(fc.integer({ min: 1, max: 60 }), fc.integer({ min: 2, max: 12 }), fc.integer({ min: 1, max: 6 }), (frames, max, batch) => {
				const w = { max: Math.max(max, batch + 1), batch };
				const messages = transcript(frames);
				const out = elideOldFrames(messages, w);
				const shown = countImages(out);
				return shown >= 1 && shown <= Math.max(w.max, 1) && out.map((m) => m.timestamp).join() === messages.map((m) => m.timestamp).join() && countImages([out.at(-1)!]) === 1;
			}),
		);
	});

	test("the prefix is stable from one turn to the next except when a batch is dropped, so the cache keeps hitting", () => {
		fc.assert(
			fc.property(fc.integer({ min: 1, max: 80 }), (frames) => {
				const before = elideOldFrames(transcript(frames), window);
				const after = elideOldFrames(transcript(frames + 1), window);
				const sameCut = omittedFrames(frames, window) === omittedFrames(frames + 1, window);
				const prefixKept = before.every((message, i) => JSON.stringify(message) === JSON.stringify(after[i]));
				return sameCut === prefixKept;
			}),
		);
	});

	test("a batch is dropped once per `batch` turns", () => {
		const cuts = Array.from({ length: 40 }, (_, i) => omittedFrames(i + 1, window));
		const changes = cuts.filter((cut, i) => i > 0 && cut !== cuts[i - 1]).length;
		expect(changes).toBeLessThanOrEqual(Math.ceil(40 / window.batch));
	});

	test("a plain-text user message passes through", () => {
		const plain: Message = { role: "user", content: "hi", timestamp: 1 };
		expect(elideOldFrames([plain], window)).toEqual([plain]);
	});
});
