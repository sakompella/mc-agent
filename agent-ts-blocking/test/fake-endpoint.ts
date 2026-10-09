/** A local stand-in for the endpoint. It records every request and answers with what `reply` returns. */
export type EndpointRequest = { path: string; headers: Record<string, string>; body: any };
export type EndpointAnswer = { text: string; usage?: Record<string, unknown> } | { status: number } | { delayMs: number };

export function startFakeEndpoint(reply: (request: EndpointRequest, n: number) => EndpointAnswer, port = 0) {
	const requests: EndpointRequest[] = [];
	const server = Bun.serve({
		port,
		hostname: "127.0.0.1",
		async fetch(req) {
			const request = { path: new URL(req.url).pathname, headers: Object.fromEntries(req.headers), body: await req.json() };
			requests.push(request);
			const answer = reply(request, requests.length);
			if ("status" in answer) return new Response("{}", { status: answer.status });
			if ("delayMs" in answer) await Bun.sleep(answer.delayMs);
			const text = "text" in answer ? answer.text : "{}";
			const usage = "usage" in answer ? answer.usage : { input_tokens: 100, output_tokens: 50, output_tokens_details: { thinking_tokens: 30 } };
			return Response.json({ id: "msg", type: "message", role: "assistant", content: [{ type: "thinking", thinking: "t", signature: "s" }, { type: "text", text }], usage });
		},
	});
	return { url: `http://127.0.0.1:${server.port}`, requests, stop: () => server.stop(true) };
}
