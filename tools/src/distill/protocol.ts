import type { AssistantMessage, Message, ToolResultMessage, UserMessage } from "../../../sandbox/src/records.ts";

/**
 * A message of a Tinker cookbook conversation, as Inkling's capture proxy builds it from the main loop's Anthropic request (`tinker_cookbook/capture/proxy/app.py`,
 * `_parse_anthropic` and `_complete`): the system prompt, the tools as one `tool_declare` message, and each user, assistant and tool message. `trainable` marks the
 * messages a supervised example trains on (`TrainOnWhat.CUSTOMIZED`).
 */
export type CookbookMessage =
	| { readonly role: "system" | "tool_declare" | "user"; readonly content: string; trainable?: boolean }
	| { readonly role: "assistant"; readonly content: string | readonly CookbookPart[]; readonly tool_calls?: readonly CookbookCall[]; trainable?: boolean }
	| { readonly role: "tool"; readonly content: string; readonly tool_call_id: string; readonly name: string; readonly is_error?: true; trainable?: boolean };

export type CookbookPart = { readonly type: "thinking"; readonly thinking: string } | { readonly type: "text"; readonly text: string };

export type CookbookCall = { readonly type: "function"; readonly id: string; readonly function: { readonly name: string; readonly arguments: string } };

/** A tool as the main loop declares it in its system message. */
export type ToolDeclaration = { readonly name: string; readonly description: string; readonly parameters: { readonly properties?: unknown; readonly required?: unknown } };

/** Whether an example's assistant targets carry Claude's thinking in Inkling's thinking channel (`thinking`), or only its words and tool calls (`actions`). */
export type ThinkingTarget = "thinking" | "actions";

/** Text the Anthropic request keeps: pi-ai drops a text block that is only whitespace. */
const kept = (text: string): boolean => text.trim().length > 0;

/**
 * The opening of every request: the system prompt and the tools. The proxy folds the system text into the renderer's tool prefix, and pi-ai sends each tool's schema
 * as `{ type: "object", properties, required }`.
 */
export const opening = (system: string, tools: readonly ToolDeclaration[]): CookbookMessage[] => [
	{ role: "system", content: system },
	{ role: "tool_declare", content: JSON.stringify(declared(tools)) },
];

/** The tools as the `tool_declare` message lists them. */
export const declared = (tools: readonly ToolDeclaration[]) =>
	tools.map((tool) => ({
		type: "function",
		function: { name: tool.name, description: tool.description, parameters: { type: "object", properties: tool.parameters.properties ?? {}, required: tool.parameters.required ?? [] } },
	}));

/** A user message, one for each of its text parts as serving renders them, or none when the request would carry no text of it. An image is refused by the proxy, so a message with one has no Inkling form: undefined. */
const userMessage = (message: UserMessage): CookbookMessage[] | undefined => {
	if (!Array.isArray(message.content)) return kept(message.content) ? [{ role: "user", content: message.content }] : [];

	if (message.content.some((part) => part.type === "image")) return undefined;

	return message.content.flatMap((part) => (part.type === "text" && kept(part.text) ? [{ role: "user" as const, content: part.text }] : []));
};

/** A tool result as the proxy reads pi-ai's `tool_result` block: its text parts joined by newlines, and `is_error` for a failed call, which Inkling's renderer marks. Undefined with an image. */
const toolMessage = (message: ToolResultMessage): CookbookMessage[] | undefined => {
	if (message.content.some((part) => part.type === "image")) return undefined;

	const result = { role: "tool" as const, content: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"), tool_call_id: message.toolCallId, name: message.toolName };

	return [message.isError ? { ...result, is_error: true } : result];
};

/**
 * An assistant message: its words joined and its tool calls, optionally carrying Claude's thinking ahead of the words.
 */
export const assistantMessage = (message: AssistantMessage, thinking: boolean): CookbookMessage[] => {
	const words = message.content.flatMap((part) => (part.type === "text" && kept(part.text) ? [part.text] : [])).join("");

	const thought = thinking
		? message.content.flatMap((part) => (part.type === "thinking" && kept(part.thinking) && part.thinking.trim() !== "[Reasoning redacted]" ? [part.thinking.trim()] : [])).join("\n\n")
		: "";

	const calls: CookbookCall[] = message.content.flatMap((part) =>
		part.type === "toolCall" ? [{ type: "function" as const, id: part.id, function: { name: part.name, arguments: JSON.stringify(part.arguments) } }] : [],
	);

	if (words.length === 0 && thought.length === 0 && calls.length === 0) return [];
	const content: string | CookbookPart[] = thought.length === 0 ? words : [{ type: "thinking", thinking: thought }, ...(words.length === 0 ? [] : [{ type: "text" as const, text: words }])];

	return [calls.length === 0 ? { role: "assistant", content } : { role: "assistant", content, tool_calls: calls }];
};

/** A message of the main conversation in Inkling's request, optionally with thinking; undefined for one the proxy refuses (an image). System messages are the opening's. */
export const historyMessage = (message: Message, thinking = false): CookbookMessage[] | undefined => {
	switch (message.role) {
		case "user":
			return userMessage(message);
		case "toolResult":
			return toolMessage(message);
		case "assistant":
			return assistantMessage(message, thinking);
		case "system":
			return [];
	}
};
