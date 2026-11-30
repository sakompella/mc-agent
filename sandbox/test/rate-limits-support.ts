import { existsSync, readFileSync } from "node:fs";
import type { Static } from "typebox";
import { AiConfig } from "../src/ai-config.ts";
import { type PauseLine, parsePauseLine } from "../src/rate-limits.ts";

/** One Anthropic messages stream answering `text` and ending the turn. */
export const answer = (text: string): Response =>
	new Response(
		[
			{
				type: "message_start",
				message: { id: "msg_test", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } },
			},
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
			{ type: "message_stop" },
		]
			.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
			.join(""),
		{ headers: { "content-type": "text/event-stream" } },
	);

/** A model service that answers the next `refusals` requests with `status` and `Retry-After: retryAfter`, and every other one with text, each after `delayMs`. */
export const scriptedService = () => {
	const script = { refusals: 0, status: 429, retryAfter: "1", delayMs: 0, stallBody: false };

	const server = Bun.serve({
		port: 0,
		fetch: async (request) => {
			await request.text();
			await Bun.sleep(script.delayMs);

			if (script.stallBody)
				return new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode("event: message_start\ndata: {"));
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				);

			if (script.refusals <= 0) return answer("ok");
			script.refusals -= 1;

			return new Response("busy", { status: script.status, headers: { "retry-after": script.retryAfter } });
		},
	});

	return { script, env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`, ANTHROPIC_API_KEY: "test-key" }, stop: () => server.stop(true) };
};

export const AI_CONFIG = { aliases: { main: { route: "anthropic", model: "claude-haiku-5-5" } } } satisfies Static<typeof AiConfig>;

export const pauseLines = (file: string): PauseLine[] =>
	existsSync(file)
		? readFileSync(file, "utf8")
				.split("\n")
				.filter((line) => line !== "")
				.map((line) => parsePauseLine(line).unwrap())
		: [];

export const until = async (held: () => boolean, ms = 10_000): Promise<void> => {
	const end = performance.now() + ms;

	while (!held() && performance.now() < end) await Bun.sleep(10);

	if (!held()) throw new Error("timed out waiting");
};
