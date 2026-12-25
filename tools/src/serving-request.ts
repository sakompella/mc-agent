import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Console, Effect } from "effect";
import { Command } from "effect/cli";
import type { Json } from "@lamo/core/json";
import { configuredAiOptions } from "../../sandbox/src/ai-config.ts";
import type { AssistantMessage, Message } from "../../sandbox/src/records.ts";
import { historyMessage, opening } from "./distill/protocol.ts";
import { CHECKOUT, runTool } from "./tool.ts";

/** Where `training/test_train.py` reads a conversation in both its forms: the exporter's and serving's. */
export const SERVING_JSON = join(CHECKOUT, "training", "fixtures", "serving-request.json");

const SYSTEM = "You play Minecraft.";

const TOOLS = ["bash", "read"].map((name) => ({
	name,
	description: `Run ${name}`,
	parameters: { type: "object" as const, properties: { command: { type: "string" } }, required: ["command"] },
}));

const assistant = (content: AssistantMessage["content"]): AssistantMessage => ({
	role: "assistant",
	content,
	api: "anthropic-messages",
	provider: "claude",
	model: "inkling",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	stopReason: "toolUse",
	timestamp: 0,
});

const answer = (id: string, name: string, texts: readonly string[], isError: boolean): Message => ({
	role: "toolResult",
	toolCallId: id,
	toolName: name,
	content: texts.map((text) => ({ type: "text", text })),
	isError,
	timestamp: 0,
});

/** What a main conversation holds that the exporter and the request could write differently: thinking, words around calls, calls answered together, failed, empty and in parts, and a user message in parts. */
const MESSAGES: readonly Message[] = [
	{ role: "user", content: "Make a crafting table.", timestamp: 0 },
	assistant([
		{ type: "thinking", thinking: "Look first.", thinkingSignature: "inkling" },
		{ type: "text", text: "Checking." },
		{ type: "toolCall", id: "toolu_1", name: "bash", arguments: { command: "bun chop.ts" } },
		{ type: "toolCall", id: "toolu_2", name: "read", arguments: { command: "a.ts" } },
	]),
	answer("toolu_1", "bash", ["exit code 1. Output:", "Unreachable: too far"], true),
	answer("toolu_2", "read", [""], false),
	assistant([{ type: "toolCall", id: "toolu_3", name: "bash", arguments: { command: "ls", timeout: 5 } }]),
	answer("toolu_3", "bash", ["exit code 0. Output:\nchop.ts"], false),
	assistant([{ type: "text", text: "I'm done." }]),
	{
		role: "user",
		content: [
			{ type: "text", text: "Keep working." },
			{ type: "text", text: " 5 min left." },
		],
		timestamp: 0,
	},
	assistant([{ type: "text", text: "Digging on." }]),
	{ role: "user", content: "Go on.", timestamp: 0 },
];

/** The body pi-ai sends for `MESSAGES` when the main loop's model is an Inkling behind the Anthropic route. */
const sentRequest = async (): Promise<Json> => {
	const ai = configuredAiOptions({ aliases: { main: { route: "anthropic", model: "inkling", imageInput: false } } }, "/unused", () => fetch, {
		ANTHROPIC_BASE_URL: "http://inkling.invalid",
		ANTHROPIC_API_KEY: "unused",
	});

	const main = ai.aliases["main"];
	const bodies: string[] = [];

	if (main?.kind !== "llm") throw new Error("the main alias is no language model");

	const record = Object.assign(
		async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
			bodies.push(String(init?.body));

			return new Response("{}", { status: 400 });
		},
		{ preconnect: () => {} },
	);

	await ai.models.complete(main.target, { systemPrompt: SYSTEM, tools: TOOLS, messages: [...MESSAGES] }, { apiKey: "unused", fetch: record, maxRetries: 0 });

	const [body] = bodies;

	if (body === undefined) throw new Error("pi-ai sent no request");

	return JSON.parse(body);
};

/** One conversation as the exporter writes it (`messages`) and as pi-ai sends it (`request`), from the same messages of a run. */
export const servingJson = async (): Promise<string> =>
	`${JSON.stringify({ messages: [...opening(SYSTEM, TOOLS), ...MESSAGES.flatMap((message) => historyMessage(message, true) ?? [])], request: await sentRequest() }, null, 1)}\n`;

const command = Command.make("serving-request", {}, () =>
	Effect.gen(function* () {
		writeFileSync(SERVING_JSON, yield* Effect.promise(servingJson));
		yield* Console.log(`wrote ${SERVING_JSON}`);
	}),
).pipe(Command.withDescription("Writes training/fixtures/serving-request.json: one conversation as the distill exporter writes it and as pi-ai sends it to a model."));

if (import.meta.main) runTool(Command.run(command, { version: "0.0.0" }));
