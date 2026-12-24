import { expect, test } from "bun:test";
import type { Context, FetchFunction } from "@earendil-works/pi-ai";
import { Value } from "typebox/value";
import { AiConfig, configuredAiOptions } from "../src/ai-config.ts";
import { CLAUDE_PROVIDER } from "../src/models/claude.ts";
import { createAi } from "../src/ai.ts";
import { createImages } from "../src/images.ts";

const ENV = { ANTHROPIC_BASE_URL: "http://claude.test", ANTHROPIC_API_KEY: "fake", OPENAI_BASE_URL: "http://gpt.test/v1", OPENAI_API_KEY: "fake" };

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3foAAAAASUVORK5CYII=";

/** A main conversation whose `read` answered with an image, as the Inkling run's did. */
const READ_AN_IMAGE: Context = {
	messages: [
		{ role: "user", content: "look", timestamp: 1 },
		{
			role: "assistant",
			content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "/tmp/shot.png" } }],
			api: "anthropic-messages",
			provider: "claude",
			model: "inkling",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "toolUse",
			timestamp: 2,
		},
		{ role: "toolResult", toolCallId: "call_1", toolName: "read", content: [{ type: "image", mimeType: "image/png", data: PNG }], isError: false, timestamp: 3 },
	],
};

const config = Value.Parse(AiConfig, {
	aliases: {
		main: { route: "anthropic", model: "inkling", imageInput: false },
		gpt: { route: "openai", model: "gpt-6-luna", imageInput: false },
		vision: { route: "anthropic", model: "claude-haiku-5-5" },
	},
});

/** The body of the request a call to `alias`'s model sends with `context`, whatever the answer. */
const sentBody = async (alias: string, context: Context): Promise<string> => {
	const ai = configuredAiOptions(Value.Parse(AiConfig, { aliases: { [alias]: config.aliases[alias] } }), "/unused", () => fetch, ENV);
	const target = ai.aliases[alias];

	if (target?.kind !== "llm") throw new Error("not an llm alias");
	let body = "";

	const record: FetchFunction = Object.assign(
		async (_input: Parameters<FetchFunction>[0], init?: Parameters<FetchFunction>[1]) => {
			body = String(init?.body);

			return new Response("{}", { status: 400 });
		},
		{ preconnect: () => {} },
	);

	await ai.models.complete(target.target, context, { apiKey: "fake", fetch: record, maxRetries: 0 });

	return body;
};

test("an alias with imageInput false is a model without image input, and no request to it carries an image; an alias that says nothing takes images", async () => {
	const ai = configuredAiOptions(config, "/unused", () => fetch, ENV);

	expect(Object.fromEntries(Object.entries(ai.aliases).map(([name, alias]) => [name, alias.target.input]))).toEqual({ main: ["text"], gpt: ["text"], vision: ["text", "image"] });

	for (const alias of ["main", "gpt"]) {
		const body = await sentBody(alias, READ_AN_IMAGE);

		expect(body).not.toContain(PNG);
	}

	expect(await sentBody("vision", READ_AN_IMAGE)).toContain(PNG);
});

test("the main loop's model is the main alias's, whatever Anthropic aliases follow it", () => {
	const mainModel = (aliases: AiConfig["aliases"]) => configuredAiOptions({ aliases }, "/unused", () => fetch, ENV).models.getModel(CLAUDE_PROVIDER, "claude-haiku-5-5");
	const haiku: AiConfig["aliases"][string] = { route: "anthropic", model: "claude-haiku-5-5", imageInput: false };

	expect(mainModel({ main: haiku, opus: { route: "anthropic", model: "claude-opus-5-5" } })?.input).toEqual(["text"]);
	expect(mainModel({ main: haiku, haiku })?.input).toEqual(["text"]);
	expect(() => mainModel({ main: haiku, haiku: { ...haiku, imageInput: true } })).toThrow("disagree on imageInput");

	const custom = configuredAiOptions(config, "/unused", () => fetch, ENV).models.getModel(CLAUDE_PROVIDER, "inkling");

	expect(custom?.input).toEqual(["text"]);
});

test("ai.generate with images to an alias whose model takes none is refused before any image is resolved", async () => {
	const resolved: unknown[] = [];

	const files = createImages(async () => {
		throw new Error("unused");
	});

	const images = {
		...files,
		resolve: (ref: Parameters<typeof files.resolve>[0]) => {
			resolved.push(ref);

			return files.resolve(ref);
		},
	};

	const { aliases, models } = configuredAiOptions(config, "/unused", () => fetch, ENV);
	const ai = createAi({ aliases, models, images, records: "/unused", fetchAs: () => fetch });
	const answer = await ai.call({ id: "1", kind: "ai.generate", model: "main", prompt: "what is this", images: [{ path: "shot.png" }] }, "execution-1", new AbortController().signal);

	expect(answer.result).toMatchObject({ error: { code: "bad-request", field: "/images" } });
	expect(resolved).toEqual([]);
});
