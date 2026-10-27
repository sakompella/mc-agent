import type { Json } from "../../src/trace.ts";

/** What the fake route answers one request with: tool calls, a closing text, or nothing until the request is aborted. */
export type RouteReply = { calls: { name: string; input: Record<string, Json> }[] } | "text" | "hang";

const event = (type: string, data: Record<string, Json>): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

/**
 * An Anthropic-compatible route over real HTTP, for a main loop in another process: the `n`th request (from 0) gets `script(n)`, streamed as the Messages API streams.
 * `requests` counts the requests, and `aborted` the hung ones the caller gave up on.
 */
export class ClaudeRoute {
	requests = 0;
	aborted = 0;
	private readonly server: ReturnType<typeof Bun.serve>;

	constructor(script: (n: number) => RouteReply) {
		this.server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			idleTimeout: 0,
			fetch: async (request) => {
				await request.text();
				const reply = script(this.requests++);

				if (reply === "hang") {
					return new Response(
						new ReadableStream({
							start: (controller) => {
								request.signal.addEventListener("abort", () => {
									this.aborted += 1;
									controller.close();
								});
							},
						}),
						{ headers: { "content-type": "text/event-stream" } },
					);
				}

				const blocks =
					reply === "text"
						? [
								event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
								event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ok" } }),
								event("content_block_stop", { index: 0 }),
							]
						: reply.calls.flatMap(({ name, input }, index) => [
								event("content_block_start", { index, content_block: { type: "tool_use", id: `toolu_${this.requests}_${index}`, name, input: {} } }),
								event("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }),
								event("content_block_stop", { index }),
							]);

				const body = [
					event("message_start", {
						message: { id: `msg_${this.requests}`, type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } },
					}),
					...blocks,
					event("message_delta", { delta: { stop_reason: reply === "text" ? "end_turn" : "tool_use" }, usage: { output_tokens: 5 } }),
					event("message_stop", {}),
				].join("");

				return new Response(body, { headers: { "content-type": "text/event-stream" } });
			},
		});
	}

	get url(): string {
		return `http://127.0.0.1:${this.server.port}`;
	}

	stop(): void {
		void this.server.stop(true);
	}
}
