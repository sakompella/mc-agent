import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { type ClaudeEndpoint, claudeProvider } from "../src/claude.ts";
import { observationId } from "../src/ids.ts";
import { carefulMovement, carefulReview } from "../src/policy/careful.ts";
import { classifierPolicy } from "../src/policy/classifier.ts";
import { deciderModel, deciderProvider } from "../src/policy/decider.ts";
import { sonnetGui } from "../src/policy/gui-sonnet.ts";
import { haikuMockModel, haikuMockProvider } from "../src/policy/haiku-mock.ts";
import { type ControlPacket, INSTINCT_CHOICE_SET } from "../src/policy/policy.ts";
import { describeRequest, inModelCall, type ModelSpan, serverTiming, type Span, type Trace, tracedFetch } from "../src/trace.ts";

const FRAME = new Uint8Array(readFileSync(join(import.meta.dir, "fixtures", "frame.png")));

const NEVER = new AbortController().signal;

const collecting = () => {
	const spans: Span[] = [];
	const trace: Trace = { now: () => performance.now(), write: (span) => spans.push(span) };

	return { spans, trace };
};

const modelSpans = (spans: readonly Span[]): Extract<Span, ModelSpan>[] => spans.flatMap((s) => (s.span === "model" ? [s] : []));

const sse = <Event extends { type: string }>(events: readonly Event[]): string[] => events.map((data) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);

/** A short successful streamed Anthropic reply, "hello", in two parts: `message_start` first, the rest after a wait. */
const STREAMED_REPLY = [
	sse([{ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } }]).join(""),
	sse([
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	]).join(""),
];

/**
 * A model service on localhost that keeps every request body as it arrived and answers each after the given waits: before the headers, and
 * between two body chunks. A streamed request gets `STREAMED_REPLY`; any other gets a 400.
 */
function slowService(headersAfterMs: number, betweenChunksMs: number) {
	const bodies: string[] = [];

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async (request) => {
			const text = await request.text();
			bodies.push(text);
			await Bun.sleep(headersAfterMs);
			const streamed = text.includes('"stream":true');
			const chunks = streamed ? STREAMED_REPLY : ['{"error":', '"no model here"}'];

			const body = new ReadableStream<Uint8Array>({
				async start(controller) {
					controller.enqueue(new TextEncoder().encode(chunks[0]));
					await Bun.sleep(betweenChunksMs);
					controller.enqueue(new TextEncoder().encode(chunks[1]));
					controller.close();
				},
			});

			return new Response(body, streamed ? { headers: { "content-type": "text/event-stream" } } : { status: 400, headers: { "content-type": "application/json" } });
		},
	});

	return { url: `http://127.0.0.1:${server.port}`, bodies, stop: () => void server.stop(true) };
}

describe("Server-Timing", () => {
	test("every named part with a duration comes back as written, and parts without one are left out", () => {
		hegel.test((tc) => {
			const names = tc.draw(gs.arrays(gs.sampledFrom(["readback", "convert", "scale", "encode", "serve", "queue"]), { maxSize: 6, unique: true }));
			const parts = names.map((name) => [name, tc.draw(gs.integers({ minValue: 0, maxValue: 100_000 })) / 10] as const);
			const header = [...parts.map(([name, ms]) => `${name};dur=${ms}`), 'note;desc="no duration"'].join(", ");
			expect(serverTiming(header)).toEqual(parts.length === 0 ? null : Object.fromEntries(parts));
		});
		expect(serverTiming(null)).toBeNull();
	});
});

describe("describeRequest", () => {
	test("it names the model and counts the pictures of an Anthropic body and of a data URL, with their decoded size", () => {
		const data = Buffer.from(FRAME).toString("base64");
		const anthropic = { model: "claude-sonnet-5-5", messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }, { type: "text", text: "go" }] }] };
		expect(describeRequest(JSON.stringify(anthropic))).toEqual({ model: "claude-sonnet-5-5", images: 1, image_bytes: FRAME.length });
		const openRouter = { model: "perplexity/pplx-decider", input: [{ image_url: `data:image/png;base64,${data}` }, { image_url: `data:image/png;base64,${data}` }] };
		expect(describeRequest(JSON.stringify(openRouter))).toEqual({ model: "perplexity/pplx-decider", images: 2, image_bytes: 2 * FRAME.length });
		expect(describeRequest("not json")).toEqual({ model: null, images: 0, image_bytes: 0 });
	});
});

/** A trace on a clock that moves only when a test moves it. */
const onManualClock = () => {
	let now = 0;
	const spans: Span[] = [];
	const trace: Trace = { now: () => now, write: (span) => spans.push(span) };

	return { spans, trace, advance: (ms: number) => void (now += ms) };
};

/**
 * `fetch` of a model service on that clock: the headers come `headersAfterMs` after the request, the first body chunk with them, and the
 * second `betweenChunksMs` later. A streamed request gets `STREAMED_REPLY`; any other gets a 400.
 */
const serviceOn = (advance: (ms: number) => void, headersAfterMs: number, betweenChunksMs: number): typeof globalThis.fetch =>
	Object.assign(async (_input: string | URL | Request, init?: RequestInit) => {
		advance(headersAfterMs);
		const streamed = String(init?.body).includes('"stream":true');
		const chunks = streamed ? STREAMED_REPLY : ['{"error":', '"no model here"}'];
		let sent = 0;

		// No queue: a chunk is made, and the clock moved, only when the reader asks for it, as the bytes of a real reply arrive.
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					if (sent === chunks.length) return controller.close();

					if (sent > 0) advance(betweenChunksMs);
					controller.enqueue(new TextEncoder().encode(chunks[sent++]));
				},
			},
			{ highWaterMark: 0 },
		);

		return new Response(body, streamed ? { headers: { "content-type": "text/event-stream" } } : { status: 400, headers: { "content-type": "application/json" } });
	}, { preconnect: () => undefined });

describe("tracedFetch", () => {
	test("a call's requests are each one span, timed from the ask, the request, the headers, the first byte and the end, and the body reads the same", async () => {
		const { trace, spans, advance } = onManualClock();
		const send = tracedFetch(trace, serviceOn(advance, 40, 40));

		const texts = await inModelCall(trace, "movement-careful-sonnet", "f00d", async () => {
			advance(20);
			const first = await (await send("http://model.test", { method: "POST", body: '{"model":"m1"}' })).text();
			const second = await (await send("http://model.test", { method: "POST", body: '{"model":"m1"}' })).text();

			return [first, second];
		});

		expect(texts).toEqual(['{"error":"no model here"}', '{"error":"no model here"}']);
		const [first, second] = modelSpans(spans);
		expect(first).toMatchObject({ service: "movement-careful-sonnet", frame: "f00d", model: "m1", attempt: 1, status: 400, request_bytes: 14, response_bytes: 25, first_token_ms: null, error: null });
		expect(first).toMatchObject({ queue_ms: 20, headers_ms: 40, first_byte_ms: 40, ms: 80 });
		expect(second).toMatchObject({ attempt: 2, queue_ms: 100 });
	});

	test("a streamed reply's first byte is its message_start and its first token the first delta, after the wait between them", async () => {
		const { trace, spans, advance } = onManualClock();
		const reply = await (await tracedFetch(trace, serviceOn(advance, 40, 40))("http://model.test", { method: "POST", body: '{"stream":true}' })).text();
		expect(reply).toBe(STREAMED_REPLY.join(""));
		const [span] = modelSpans(spans);
		expect(span).toMatchObject({ first_byte_ms: 40, first_token_ms: 80, ms: 80 });
	});

	test("a request outside any call has no queue time, and a failed request is a span with its error", async () => {
		const { trace, spans, advance } = onManualClock();
		await (await tracedFetch(trace, serviceOn(advance, 0, 0))("http://model.test", { method: "POST", body: "{}" })).arrayBuffer();
		await expect(tracedFetch(trace)("http://127.0.0.1:1/", { method: "POST", body: "{}" })).rejects.toThrow();
		const [outside, failed] = modelSpans(spans);
		expect(outside).toMatchObject({ service: "unknown", queue_ms: null, model: null });
		expect(failed).toMatchObject({ status: null, headers_ms: null });
		expect(failed!.error).not.toBeNull();
	});
});

describe("with tracing on, every model service sends the same bytes", () => {
	const service = slowService(0, 0);
	afterAll(service.stop);
	const endpoint: ClaudeEndpoint = { baseUrl: service.url, apiKey: "not-a-key" };
	const readFrame = () => FRAME;

	const packet: ControlPacket = {
		image: { sha256: "abc", bytes: FRAME.length },
		ageMs: 40,
		instruction: "Walk toward the open area ahead.",
		instructionRevision: null,
		input: { running: "forward", remainingMs: 200 },
		outcomes: ["forward 500 ms applied"],
		screen: "game",
		damage: null,
		mindActions: [],
		heightGrid: null,
		crosshair: null,
		entities: null,
	};

	/** Every service called once with `send` as its fetch and `trace` on the mind's provider. */
	const callAll = async (send: typeof globalThis.fetch, trace: Trace | undefined) => {
		await carefulMovement({ readFrame, endpoint, fetch: send }).propose(packet, NEVER);
		await carefulReview({ readFrame, endpoint, fetch: send }).review(packet, NEVER);
		await sonnetGui({ readFrame, endpoint, fetch: send }).propose({ observation: observationId("o1"), image: packet.image, ageMs: 40, screenText: "Screen: inventory", instruction: null, recent: [] }, NEVER);
		const models = createModels();
		models.setProvider(haikuMockProvider({ endpoint, fetch: send }));
		await classifierPolicy({ models, model: haikuMockModel(service.url), readFrame, choices: INSTINCT_CHOICE_SET }).propose(packet, NEVER);
		const decider = createModels();
		decider.setProvider(deciderProvider({ baseUrl: service.url, apiKey: () => "not-a-key", fetch: send }));
		await classifierPolicy({ models: decider, model: deciderModel(service.url), readFrame, choices: INSTINCT_CHOICE_SET }).propose(packet, NEVER);
		const claude = claudeProvider(endpoint, trace);
		const mind = claude.getModels()[0]!;
		const image = { type: "image" as const, data: Buffer.from(FRAME).toString("base64"), mimeType: "image/png" };
		const minds = createModels();
		minds.setProvider(claude);
		const reply = await minds.streamSimple(mind, { systemPrompt: "Play.", messages: [{ role: "user", content: [{ type: "text", text: "The game started." }, image], timestamp: 0 }] }, { maxTokens: 64, sessionId: "fixed-session" }).result();

		return { stop: reply.stopReason, error: reply.errorMessage ?? null, content: reply.content };
	};

	test("the careful, review, GUI, Haiku, Decider and mind request bodies arrive byte for byte as without it, the mind's streamed reply reads the same, and each made a span", async () => {
		const plainReply = await callAll(globalThis.fetch, undefined);
		const plain = service.bodies.splice(0);
		const { trace, spans } = collecting();
		const tracedReply = await callAll(tracedFetch(trace), trace);
		const traced = service.bodies.splice(0);
		expect(plain).toHaveLength(6);
		expect(traced).toEqual(plain);
		expect(plainReply).toEqual({ stop: "stop", error: null, content: [{ type: "text", text: "hello" }] });
		expect(tracedReply).toEqual(plainReply);
		expect(modelSpans(spans).map((s) => [s.service, s.images, s.image_bytes, s.first_token_ms === null])).toEqual([...Array.from({ length: 5 }, () => ["unknown", 1, FRAME.length, true]), ["mind", 1, FRAME.length, false]]);
	});
});
