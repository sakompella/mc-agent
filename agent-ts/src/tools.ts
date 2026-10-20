import type { Message, TSchema } from "@earendil-works/pi-ai";
import { type ToolExecutionResult, type ToolRegistration, defineTool } from "@earendil-works/pi-durable";
import { Result, TaggedError } from "better-result";
import type { Static } from "typebox";
import { PICTURE_NOTE_LABELS } from "./picture-notes.ts";

/**
 * The agent's tools, in two kinds. An async tool starts something in the game: it answers "running" at once and the real result comes
 * later as an event in the conversation. A blocking tool answers directly, and only when it is quick and does not touch the game, such as
 * `notes` or `recall`. The types make the rule hold: a blocking tool has no way to say it touches the game, so one that does cannot be declared.
 */
type Described<P extends TSchema> = { name: string; description: string; parameters: P };

export type BlockingTool<P extends TSchema> = Described<P> & {
	kind: "blocking";
	/** A blocking tool never touches the game. */
	touchesGame?: false;
	/** Whether a crash may run it again. Only a tool whose second run changes nothing is safe. */
	replay: "safe" | "unsafe";
	/** A test switch: a successful result ends the turn, as an async tool's does (once every call of the round does). Left out, the turn goes on. */
	endsTurn?: boolean;
	run(args: Static<P>): Promise<Result<string, ToolRefusal>>;
};

export type AsyncTool<P extends TSchema> = Described<P> & {
	kind: "async";
	touchesGame: boolean;
	/** Starts the work and returns the immediate reply. It must not wait for the work to finish. */
	start(args: Static<P>): Promise<Result<string, ToolRefusal>>;
};

export type AgentTool<P extends TSchema = TSchema> = BlockingTool<P> | AsyncTool<P>;

/** A tool call the agent should hear about as an error, with the reason in words. */
export class ToolRefusal extends TaggedError("ToolRefusal")<{ message: string }> {}

const textResult = (value: string) => [{ type: "text" as const, text: value }];

const failed = (refusal: ToolRefusal): ToolExecutionResult => ({ content: textResult(refusal.message), isError: true });

/** What the harness hears of one call. An async tool that started ends the turn, and a blocking one does not unless its test switch says so. It needs only the call's arguments. */
export const executor =
	<P extends TSchema>(tool: AgentTool<P>) =>
	async (args: Static<P>): Promise<ToolExecutionResult> =>
		tool.kind === "blocking"
			? (await tool.run(args)).match<ToolExecutionResult>({ ok: (reply) => (tool.endsTurn === true ? { content: textResult(reply), control: { terminate: true } } : { content: textResult(reply) }), err: failed })
			: (await tool.start(args)).match<ToolExecutionResult>({ ok: (reply) => ({ content: textResult(reply), control: { terminate: true } }), err: failed });

/** The pi-durable registration of a tool. An async tool ends its turn once every call of the round is async, until an event arrives. */
export const register = <P extends TSchema>(tool: AgentTool<P>): ToolRegistration<P> =>
	defineTool({ name: tool.name, description: tool.description, parameters: tool.parameters, replay: tool.kind === "blocking" ? tool.replay : "unsafe", execute: executor(tool) });

/**
 * Keeps the pictures of the last `keep` messages that have any. Older ones become a line of text, before any text is dropped, and the
 * height grid, crosshair target and entities in view that came right after an older picture go with it.
 */
export function limitImages(messages: readonly Message[], keep: number): Message[] {
	let seen = 0;
	const kept = new Set<Message>();

	for (let i = messages.length - 1; i >= 0 && seen < keep; i--) {
		const message = messages[i];

		if (message === undefined || message.role !== "user" || !Array.isArray(message.content)) continue;

		if (message.content.some((block) => block.type === "image")) {
			kept.add(message);
			seen += 1;
		}
	}

	return messages.map((message) => {
		if (message.role !== "user" || !Array.isArray(message.content) || kept.has(message)) return message;
		const blocks = message.content;

		if (!blocks.some((block) => block.type === "image")) return message;

		const noteOfPicture = (i: number): boolean => {
			const block = blocks[i];

			if (block?.type !== "text" || !PICTURE_NOTE_LABELS.some((label) => block.text.startsWith(label))) return false;

			return blocks[i - 1]?.type === "image" || noteOfPicture(i - 1);
		};

		return { ...message, content: blocks.filter((_, i) => !noteOfPicture(i)).map((block) => (block.type === "image" ? { type: "text" as const, text: "[an earlier picture, no longer attached]" } : block)) };
	});
}
