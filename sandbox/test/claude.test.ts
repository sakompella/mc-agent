import { expect, test } from "bun:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { claudeProvider } from "../src/models/claude.ts";
import { listPrice } from "../src/models/prices.ts";

const CONTEXT = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 0 }] });

test("any model id an alias names reaches the Anthropic request unchanged, thinking adaptively at the main loop's effort", async () => {
	await hegel.testAsync(async (tc) => {
		const id = tc.draw(gs.text({ minSize: 1, maxSize: 120 }));
		const provider = claudeProvider({ baseUrl: "http://claude.test", apiKey: "not-a-key" }, new Map([[id, ["text", "image"]]]));
		const model = provider.getModels().find((candidate) => candidate.id === id);

		if (model === undefined) throw new Error("the alias's model was not registered");
		let payload: unknown;
		await provider
			.streamSimple(model, CONTEXT, {
				reasoning: "medium",
				apiKey: "not-a-key",
				onPayload: (body) => {
					payload = body;
					throw new Error("stop before sending");
				},
			})
			.result();
		expect(payload).toMatchObject({ model: id, thinking: { type: "adaptive" }, output_config: { effort: "medium" } });
	});
});

const sse = <Data extends { type: string }>(event: string, data: Data): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** One answer whose usage reports `cacheWrite` tokens written, `write1h` of them at the 1-hour retention, as the Claude route reports them. */
const answerWithWrites = (cacheWrite: number, write1h: number): Response => {
	const usage = {
		input_tokens: 10,
		output_tokens: 0,
		cache_read_input_tokens: 0,
		cache_creation_input_tokens: cacheWrite,
		cache_creation: { ephemeral_5m_input_tokens: cacheWrite - write1h, ephemeral_1h_input_tokens: write1h },
	};

	const body = [
		sse("message_start", { type: "message_start", message: { id: "msg", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], usage } }),
		sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
		sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } }),
		sse("content_block_stop", { type: "content_block_stop", index: 0 }),
		sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { ...usage, output_tokens: 1 } }),
		sse("message_stop", { type: "message_stop" }),
	].join("");

	return new Response(body, { headers: { "content-type": "text/event-stream" } });
};

const sonnet = () => {
	const provider = claudeProvider({ baseUrl: "http://claude.test", apiKey: "not-a-key" }, new Map(), (model) => listPrice(model) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	const model = provider.getModels().find((candidate) => candidate.id === "claude-sonnet-5-5");

	if (model === undefined) throw new Error("sonnet is built in");

	return { provider, model };
};

test("the request asks for the provider's default (5-minute) cache retention", async () => {
	const { provider, model } = sonnet();
	let payload: unknown;
	await provider
		.streamSimple(model, CONTEXT, {
			apiKey: "not-a-key",
			onPayload: (body) => {
				payload = body;
				throw new Error("stop before sending");
			},
		})
		.result();
	const marks = JSON.stringify(payload).match(/"cache_control":\{[^}]*\}/g) ?? [];

	expect(marks.length).toBeGreaterThan(0);
	expect(new Set(marks)).toEqual(new Set(['"cache_control":{"type":"ephemeral"}']));
});

test("a cache write the route bills at the 1-hour retention costs twice the input rate; one at the 5-minute retention costs the list write rate", async () => {
	await hegel.testAsync(async (tc) => {
		const write1h = tc.draw(gs.integers({ minValue: 0, maxValue: 200_000 }));
		const write5m = tc.draw(gs.integers({ minValue: 0, maxValue: 200_000 }));
		const { provider, model } = sonnet();

		const answer = await provider
			.streamSimple(model, CONTEXT, { apiKey: "not-a-key", fetch: Object.assign(async () => answerWithWrites(write1h + write5m, write1h), { preconnect: () => undefined }) })
			.result();

		const price = listPrice("claude-sonnet-5-5");

		if (price === undefined) throw new Error("sonnet has a list price");
		expect(answer.usage.cacheWrite).toBe(write1h + write5m);
		expect(answer.usage.cost.cacheWrite).toBeCloseTo((write5m * price.cacheWrite + write1h * price.input * 2) / 1_000_000, 9);
	});
});
