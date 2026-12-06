import type { AssistantMessage } from "../../../sandbox/src/records.ts";
import { type Json, matchJson } from "@lamo/core/json";
import type { CookbookMessage, CookbookPart } from "./protocol.ts";

/** File names a turn names: `public.ts`, `3.log`, `pillar.ts` (a `.log` only with a number, so `console.log` is not one). */
const FILE = /(?:[\w-]+(?:\.[\w-]+)*\.(?:ts|js|mjs|json|jsonl|md|txt|sh)|\b\d+\.log)\b/g;

/** SDK members a turn uses: `bot.gather`, `core.observe`, `mcsdk.waitFor`. */
const MEMBER = /\b(?:bot|core|ai|reflex|mcsdk)\.[A-Za-z_]\w*/g;

/** Names of errors and types a turn names: `NoTarget`, `BadArgument`, `TypeError`. */
const CAMEL = /\b[A-Z][a-z]+(?:[A-Z][a-z0-9]*)+\b/g;

/** Names the turn makes itself: files it writes, and types, classes, functions and constants it declares. */
const DEFINED = [/(?:>|\btee\s+(?:-a\s+)?)\s*([\w./-]+)/g, /\b(?:type|interface|class|function|const|let|enum)\s+([A-Za-z_]\w*)/g];

/** A tool call argument as it reads: a string as itself, not as JSON text, which escapes its newlines and quotes. */
export const valueText = (value: Json): string => {
	const json = (): string => JSON.stringify(value);

	return matchJson(value, { null: json, boolean: json, number: json, bigint: json, float: json, string: (text) => text, list: json, fields: json });
};

/** The text of a target turn, and the files it writes. */
const textOf = (message: AssistantMessage) => {
	const written: string[] = [];

	const parts = message.content.flatMap((part): string[] => {
		if (part.type === "text") return [part.text];

		if (part.type === "thinking") return [part.thinking];

		if (part.type !== "toolCall") return [];
		const { path, ...rest } = part.arguments;

		if (part.name === "write" && path !== undefined) written.push(valueText(path));

		return Object.values(part.name === "write" ? rest : part.arguments).map(valueText);
	});

	return { used: parts.join("\n"), written };
};

const basename = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/**
 * What a target turn names that its real context held (`seen`, the text of every message before it) but its window does not, in neither the summary nor the kept
 * messages nor the opening (`window`): file names, SDK members and the names of errors and types, leaving out those the turn makes itself. A turn that names one
 * may rest on context the compaction took from Inkling.
 */
export const missingContext = (target: AssistantMessage, window: string, seen: string): string[] => {
	const { used, written } = textOf(target);
	const made = new Set([...written.map(basename), ...DEFINED.flatMap((pattern) => [...used.matchAll(pattern)].map((match) => basename(match[1] ?? "")))]);
	const named = new Set([...(used.match(FILE) ?? []), ...(used.match(MEMBER) ?? []), ...(used.match(CAMEL) ?? [])]);

	return [...named].filter((name) => !made.has(name) && !window.includes(name) && seen.includes(name));
};

/** A tool call's arguments as their values read, not as JSON text, which escapes their newlines and quotes. */
const argumentText = (json: string): string => {
	// SAFETY: a cookbook call's arguments are the JSON text of the call's argument object (`assistantMessage`).
	const values = Object.values(JSON.parse(json) as { readonly [name: string]: Json });

	return values.map(valueText).join("\n");
};

/** The text a window shows the model, for `missingContext`: every message's content and tool call arguments. */
export const windowText = (messages: readonly CookbookMessage[]): string =>
	messages
		.map((message) => {
			const content = Array.isArray(message.content) ? message.content.map((part: CookbookPart) => (part.type === "text" ? part.text : part.thinking)).join("\n") : message.content;

			return message.role === "assistant" && message.tool_calls !== undefined ? `${content}\n${message.tool_calls.map((call) => argumentText(call.function.arguments)).join("\n")}` : content;
		})
		.join("\n");
