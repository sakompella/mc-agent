import { expect, test } from "bun:test";
import type { FetchFunction } from "@earendil-works/pi-ai";
import { Value } from "typebox/value";
import defaults from "../ai-defaults.json";
import { AiConfig, configuredAiOptions } from "../src/ai-config.ts";

const ENV = {
	ANTHROPIC_BASE_URL: "http://claude.test",
	ANTHROPIC_API_KEY: "fake",
	OPENAI_BASE_URL: "http://gpt.test/v1",
	OPENAI_API_KEY: "fake",
};

/** The headers `<PREFIX>_CUSTOM_HEADERS` of ENV gives every request of its route. */
const CUSTOM = { "x-agent": "tester", "x-project": "a b:c" };

const ENV_WITH_HEADERS = { ...ENV, ANTHROPIC_CUSTOM_HEADERS: "X-Agent: tester\n\nX-Project:  a b:c ", OPENAI_CUSTOM_HEADERS: "X-Agent: tester\nX-Project: a b:c" };

const ROUTES = [
	{ route: "anthropic", model: "claude-sonnet-5-5" },
	{ route: "openai", model: "gpt-6-luna" },
] as const;

/** A fetch that gives `seen` the headers of each request and answers 400. */
const recordingHeaders = (seen: (headers: Headers) => void): FetchFunction =>
	Object.assign(
		async (_input: Parameters<FetchFunction>[0], init?: Parameters<FetchFunction>[1]) => {
			seen(new Headers(init?.headers));

			return new Response("{}", { status: 400 });
		},
		{ preconnect: () => {} },
	);

/** The headers of the request a call to the alias's model sends, whatever the answer. */
const sentHeaders = async (route: (typeof ROUTES)[number], run: string | undefined, call: "stream" | "complete" | "completeSimple" | "streamSimple", conversation?: string): Promise<Headers> => {
	const ai = configuredAiOptions(Value.Parse(AiConfig, { aliases: { main: route } }), "/unused", () => fetch, ENV_WITH_HEADERS, undefined, undefined, run);
	const main = ai.aliases.main;

	if (main?.kind !== "llm") throw new Error("no main llm alias");
	let headers = new Headers();

	const record = recordingHeaders((seen) => {
		headers = seen;
	});

	const context = { messages: [{ role: "user" as const, content: "Hi.", timestamp: 1 }] };
	const options = { apiKey: "fake", fetch: record, maxRetries: 0, sessionId: conversation };

	const sent = ai.models[call](main.target, context, options);

	if ("result" in sent) await sent.result();
	else await sent;

	return headers;
};

test("a model carries no header the environment does not give it", () => {
	const ai = configuredAiOptions(Value.Parse(AiConfig, { aliases: { ...defaults.aliases, gpt: ROUTES[1] } }), "/unused", () => fetch, ENV);

	for (const model of [...ai.models.getModels("claude"), ...ai.models.getModels("openai")]) expect(model.headers).toEqual({});
});

test("a custom headers line that is not Name: Value does not start the table", () => {
	for (const route of ROUTES) {
		const name = `${route.route.toUpperCase()}_CUSTOM_HEADERS`;

		expect(() => configuredAiOptions(Value.Parse(AiConfig, { aliases: { main: route } }), "/unused", () => fetch, { ...ENV, [name]: "X-Agent: tester\nno colon" })).toThrow(name);
	}
});

test("a request of any route carries its custom headers and the run's id as X-Session-ID, whichever call sends it and whatever conversation it is in", async () => {
	for (const route of ROUTES) {
		for (const call of ["stream", "streamSimple", "complete", "completeSimple"] as const) {
			for (const conversation of [undefined, "conversation-1", "conversation-2"]) {
				const headers = await sentHeaders(route, "agent-2026-11-22-run", call, conversation);

				expect(Object.fromEntries(Object.keys(CUSTOM).map((name) => [name, headers.get(name)]))).toEqual(CUSTOM);
				expect(headers.get("x-session-id")).toBe("agent-2026-11-22-run");
			}
		}
	}
});

test("two runs send different X-Session-IDs, and a request that brings its own header keeps it", async () => {
	const route = ROUTES[0];
	const first = await sentHeaders(route, "run-one", "completeSimple");
	const second = await sentHeaders(route, "run-two", "completeSimple");

	expect([first.get("x-session-id"), second.get("x-session-id")]).toEqual(["run-one", "run-two"]);
	const ai = configuredAiOptions(Value.Parse(AiConfig, { aliases: { main: route } }), "/unused", () => fetch, ENV, undefined, undefined, "run-one");
	const main = ai.aliases.main;

	if (main?.kind !== "llm") throw new Error("no main llm alias");
	let own = new Headers();

	await ai.models.completeSimple(
		main.target,
		{ messages: [{ role: "user", content: "Hi.", timestamp: 1 }] },
		{
			apiKey: "fake",
			maxRetries: 0,
			headers: { "X-Session-ID": "mine" },
			fetch: recordingHeaders((seen) => {
				own = seen;
			}),
		},
	);

	expect(own.get("x-session-id")).toBe("mine");
});

test("a table built without a run id sends no X-Session-ID", async () => {
	expect((await sentHeaders(ROUTES[0], undefined, "completeSimple")).has("x-session-id")).toBe(false);
});
