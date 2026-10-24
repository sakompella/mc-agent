import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { type ClaudeEndpoint, claudeProvider } from "../../sandbox/src/models/claude.ts";
import { observationId } from "../../sandbox/src/bridge/ids.ts";
import { carefulMovement, carefulReview } from "../src/policy/careful.ts";
import { classifierPolicy } from "../src/policy/classifier.ts";
import { deciderModel, deciderProvider } from "../../sandbox/src/models/decider.ts";
import { sonnetGui } from "../src/policy/gui-sonnet.ts";
import { haikuMockModel, haikuMockProvider } from "../src/policy/haiku-mock.ts";
import { type ControlPacket, INSTINCT_CHOICE_SET } from "../src/policy/policy.ts";
import { type ModelSpan, type Span, type Trace, tracedFetch } from "../../sandbox/src/models/trace.ts";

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
