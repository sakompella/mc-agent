import { expect, test } from "bun:test";
import { Value } from "typebox/value";
import { AiConfig, configuredAiOptions } from "../src/ai-config.ts";
import { takeProviderTiming } from "../src/provider-timing.ts";

const KIMI = Value.Parse(AiConfig, { aliases: { main: { route: "cerebras", model: "moonshotai-kimi-k3.1-pro-trial", effort: "high" } } });

const start = (env: NodeJS.ProcessEnv) => configuredAiOptions(KIMI, "/unused", () => fetch, env);

const ROUTE = { CEREBRAS_BASE_URL: "http://route.test/v1", CEREBRAS_API_KEY: "route-key" };

test("a dedicated Cerebras model's requests name the endpoint ID the environment gives, and its name where it gives none", () => {
	expect(start({ ...ROUTE, CEREBRAS_MOONSHOTAI_KIMI_K3_1_PRO_TRIAL_ENDPOINT_ID: "ep-123" }).aliases.main?.target).toMatchObject({ id: "ep-123", baseUrl: "http://route.test/v1" });
	expect(start(ROUTE).aliases.main?.target.id).toBe("moonshotai-kimi-k3.1-pro-trial");
});

test("a dedicated endpoint with its own base URL and key is called there, its key is scrubbed, and the route's pair is not needed", () => {
	const ai = start({ CEREBRAS_MOONSHOTAI_KIMI_K3_1_PRO_TRIAL_BASE_URL: "http://dedicated.test/v1", CEREBRAS_MOONSHOTAI_KIMI_K3_1_PRO_TRIAL_API_KEY: "dedicated-key" });

	expect(ai.aliases.main?.target).toMatchObject({ baseUrl: "http://dedicated.test/v1", provider: "cerebras-moonshotai-kimi-k3.1-pro-trial" });
	expect(ai.secrets).toEqual(["dedicated-key"]);
	expect(() => start({})).toThrow("the cerebras route requires CEREBRAS_BASE_URL");
});

test("the endpoint ID settings are the dedicated model's alone: a shared Cerebras model keeps its name and the route's pair", () => {
	const shared = Value.Parse(AiConfig, { aliases: { main: { route: "cerebras", model: "qwen-3.8-27b" } } });

	const ai = configuredAiOptions(shared, "/unused", () => fetch, { ...ROUTE, CEREBRAS_QWEN_3_8_27B_ENDPOINT_ID: "ignored" });

	expect(ai.aliases.main?.target).toMatchObject({ id: "qwen-3.8-27b", provider: "cerebras", baseUrl: "http://route.test/v1" });
});

type Delta = { role?: string; reasoning?: string; tool_calls?: { index: number; id: string; type: "function"; function: { name: string; arguments: string } }[] };

const sseChunks = (delta: Delta, finish: string | null): string =>
	`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "ep-123", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/** What Cerebras answers a Kimi request in its documented shape: the reasoning in `delta.reasoning`, then a tool call (inference-docs.cerebras.ai/capabilities/reasoning, 2026-11-21). */
const KIMI_ANSWER =
	sseChunks({ role: "assistant", reasoning: "The tree is " }, null) +
	sseChunks({ reasoning: "north of me." }, null) +
	sseChunks({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } }] }, null) +
	sseChunks({}, "tool_calls") +
	`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "ep-123", choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`;

test("a Cerebras reply's time_info and reasoning tokens are kept for the span of its call, once", async () => {
	const usage = {
		id: "c9",
		object: "chat.completion.chunk",
		model: "ep-123",
		choices: [],
		usage: { prompt_tokens: 10, completion_tokens: 5, completion_tokens_details: { reasoning_tokens: 3 } },
		time_info: { queue_time: 30.5, prompt_time: 0.25, completion_time: 1.5 },
	};

	const server = Bun.serve({
		port: 0,
		fetch: async () =>
			new Response(`${sseChunks({ role: "assistant", reasoning: "x" }, null).replace("c1", "c9")}data: ${JSON.stringify(usage)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			}),
	});

	try {
		const ai = configuredAiOptions(KIMI, "/unused", () => fetch, { CEREBRAS_BASE_URL: `http://127.0.0.1:${server.port}/v1`, CEREBRAS_API_KEY: "route-key" });
		const main = ai.aliases.main;

		if (main?.kind !== "llm") throw new Error("no main llm alias");
		const answer = await ai.models.completeSimple(main.target, { messages: [{ role: "user", content: "Hi.", timestamp: 1 }] }, { apiKey: "route-key" });

		expect(answer.usage.reasoning).toBe(3);
		expect(takeProviderTiming(answer.responseId)).toEqual({ queueMs: 30_500, promptMs: 250, completionMs: 1500 });
		expect(takeProviderTiming(answer.responseId)).toBeNull();
	} finally {
		await server.stop(true);
	}
});

type Sent = {
	messages: { role: string; reasoning?: string; tool_calls?: { id: string }[] }[];
	reasoning_effort?: string;
	clear_thinking?: string;
	max_completion_tokens?: number;
	prompt_cache_key?: string;
};

test("a Kimi reply's reasoning is sent back in the next request as the assistant message's `reasoning`, beside its tool call, with the effort and no clear_thinking", async () => {
	const bodies: Sent[] = [];

	const server = Bun.serve({
		port: 0,
		fetch: async (request) => {
			bodies.push(JSON.parse(await request.text()));

			return new Response(KIMI_ANSWER, { headers: { "content-type": "text/event-stream" } });
		},
	});

	try {
		const ai = configuredAiOptions(KIMI, "/unused", () => fetch, {
			CEREBRAS_BASE_URL: `http://127.0.0.1:${server.port}/v1`,
			CEREBRAS_API_KEY: "route-key",
			CEREBRAS_MOONSHOTAI_KIMI_K3_1_PRO_TRIAL_ENDPOINT_ID: "ep-123",
		});

		const main = ai.aliases.main;

		if (main?.kind !== "llm") throw new Error("no main llm alias");
		const options = { reasoning: "high" as const, apiKey: "route-key", sessionId: "conversation-1" };
		const first = await ai.models.completeSimple(main.target, { messages: [{ role: "user", content: "Find a tree.", timestamp: 1 }] }, options);

		expect(first.content.map((block) => block.type)).toEqual(["thinking", "toolCall"]);

		await ai.models.completeSimple(
			main.target,
			{
				messages: [
					{ role: "user", content: "Find a tree.", timestamp: 1 },
					first,
					{ role: "toolResult", toolCallId: "call_1", toolName: "bash", content: [{ type: "text", text: "tree.txt" }], isError: false, timestamp: 2 },
				],
			},
			options,
		);

		expect(bodies[1]?.messages.find((message) => message.role === "assistant")).toMatchObject({ reasoning: "The tree is north of me.", tool_calls: [{ id: "call_1" }] });
		expect(bodies.map((body) => body.reasoning_effort)).toEqual(["high", "high"]);
		expect(bodies.map((body) => "clear_thinking" in body)).toEqual([false, false]);
		expect(bodies.map((body) => body.prompt_cache_key)).toEqual(["conversation-1", "conversation-1"]);

		await ai.models.completeSimple(main.target, { messages: [{ role: "user", content: "Again.", timestamp: 3 }] }, { reasoning: "high", apiKey: "route-key" });
		expect(bodies[2] !== undefined && "prompt_cache_key" in bodies[2]).toBe(false);
		expect(bodies.every((body) => (body.max_completion_tokens ?? Infinity) <= 32_768)).toBe(true);
	} finally {
		await server.stop(true);
	}
});
