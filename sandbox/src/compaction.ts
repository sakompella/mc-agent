import type { Context } from "@earendil-works/chord";
import type { AssistantMessage, Message, Models, SimpleStreamOptions, ThinkingLevel, ToolCall } from "@earendil-works/pi-ai";
import type { CompactionPolicy, ModelRef } from "@earendil-works/pi-durable";
import type { CompactionSettings } from "../../liveeval/src/run-spec.ts";

/**
 * pi-durable's compaction thresholds for a conversation whose model accepts `maxInput` tokens of input (the model's `contextWindow`, which
 * `OPENAI_LIMITS` and `claude.ts` set to the input limit). The turn blocks on a compaction above `maxInput - reserveTokens`. The reserve,
 * kept free for the answer and the summary request, is 15% of `maxInput`, at least 16k and at most 128k, and never more than a quarter of
 * `maxInput`. Compaction starts in the background at the lowest of 500k tokens, 80% of `maxInput`, and 10% of `maxInput` below the blocking
 * threshold, so a small window's summary has some turns to finish in before the turn would block. The recent context kept verbatim is 4%
 * of `maxInput`, at least 8k and at most 40k, and never more than 15% of `maxInput`. A 1M window compacts as without the floors; a 65k
 * window starts at 42.6k, blocks at 49.2k and keeps 8k. A run spec's `compaction` replaces each of the three it names.
 */
export const compactionFor = (maxInput: number, settings: CompactionSettings = {}): CompactionPolicy => {
	const share = (fraction: number): number => Math.floor(maxInput * fraction);
	const reserveTokens = settings.reserve_tokens ?? Math.min(128_000, Math.max(share(0.15), Math.min(16_384, share(0.25))));
	const blocking = maxInput - reserveTokens;
	const backgroundStart = settings.background_start_tokens ?? Math.min(500_000, share(0.8), blocking - share(0.1));
	const keepRecentTokens = settings.keep_recent_tokens ?? Math.min(40_000, Math.max(share(0.04), Math.min(8_000, share(0.15))));

	return { enabled: true, reserveTokens, keepRecentTokens, backgroundTokens: blocking - backgroundStart };
};

/** A summary request pi-durable made to the model, once it settled, with the provider session of the conversation it summarizes (pi-durable's `ProviderDoc`). */
export interface SummaryCall {
	readonly message: AssistantMessage;
	readonly start: Date;
	readonly end: Date;
	readonly sessionId: string | undefined;
}

/**
 * `models` that report each summary request. pi-durable asks `completeSimple` for nothing but a compaction's summary (a turn streams),
 * and keeps the spend of those requests out of the conversation's entries, so the trace would not see them otherwise.
 */
export const reportingSummaries = (models: Models, onSummary: (call: SummaryCall) => Promise<void>): Models =>
	Object.create(models, {
		completeSimple: {
			value: async (...request: Parameters<Models["completeSimple"]>): Promise<AssistantMessage> => {
				const start = new Date();
				const message = await models.completeSimple(...request);

				await onSummary({ message, start, end: new Date(), sessionId: request[2]?.sessionId });

				return message;
			},
		},
	});

/** The most of a tool result's start and of its end a summary's transcript keeps, in characters: 2,000 in all, as pi-durable's stock summary keeps, with an end long enough for a whole state block. */
const TOOL_RESULT_HEAD_CHARS = 800;

const TOOL_RESULT_TAIL_CHARS = 1_200;

const GAME_SUMMARY_SYSTEM = `You write the record a Minecraft-playing agent continues its run from once the older part of its conversation is cut. Do not continue the conversation and do not answer anything in it. Write only the record.`;

const gameSummaryPrompt = (
	objective: string,
	time: string,
): string => `The conversation above is the older part of a run of an agent that plays Minecraft by writing TypeScript programs in /work/code and running them with bash in a sandbox. The run's objective, from the first message of the run, which the conversation may no longer show:

<objective>
${objective}
</objective>

The run's time, on the clock of the messages' stamps: ${time}.

The agent continues from your record and the newest part of the conversation, which it keeps. If the conversation starts with an earlier record, carry its facts forward and bring them up to date with the newer messages. Write facts the conversation shows. Do not give advice on how to play. Where two observations disagree, give the newer one and say it is the newer. Where something was never observed, say it is unknown. Mark a plan that later messages overtook as stale.

Use this format:

## Objective
[The objective above, word for word.]
Time: [as given above]

## Inventory and hotbar
[The newest observed hotbar, slot by slot with the indices the observation gave, which slot is selected, the rest of the inventory, health and hunger, and which message they come from.]

## Programs in /work/code
[Each program: its path, what it does, its arguments, and what it assumes, such as paths, files it reads or writes, hotbar slots and headings. Say which are known to fail.]

## What the SDK and the tools do
[What the conversation showed of mcsdk, the harness and the tools: calls, their arguments, what they return and how they fail, and which docs the agent read and what they said that it used.]

## Running
[Bash commands and programs still running at the end of the conversation, with their bash ids and log paths, or "none".]

## Recent actions
[The last outcome of each recent action: the command or program, and what it reported.]

## Open failures
[Errors and problems not resolved yet, with their exact error text.]

## Deaths
[Each death: when, its cause as the message gave it, and what was lost. Or "none".]

## Where things are
[What the agent knows about where things are, in its own terms: landmarks, directions and distances from the player or from each other, headings it used. No coordinates.]

## Next step
[The concrete next step the agent chose last, in its words.]`;

const contentText = (content: string | readonly { type: string; text?: string }[]): string =>
	Array.isArray(content) ? content.flatMap((block) => (block.type === "text" && block.text !== undefined ? [block.text] : [])).join("\n") : String(content);

const truncated = (text: string): string => {
	const cut = text.length - TOOL_RESULT_HEAD_CHARS - TOOL_RESULT_TAIL_CHARS;

	return cut <= 0 ? text : `${text.slice(0, TOOL_RESULT_HEAD_CHARS)}\n\n[... ${cut} characters cut ...]\n\n${text.slice(-TOOL_RESULT_TAIL_CHARS)}`;
};

const toolCallText = (call: ToolCall): string =>
	`${call.name}(${Object.entries(call.arguments)
		.map(([key, value]) => `${key}=${JSON.stringify(value)}`)
		.join(", ")})`;

/** One message as lines of the plain-text transcript `transcript` reads. */
export const transcriptParts = (message: Message): string[] => {
	if (message.role === "system") return [];

	if (message.role !== "assistant") {
		const text = contentText(message.content);

		if (text.length === 0) return [];

		return [message.role === "user" ? `[User]: ${text}` : `[Tool result]: ${truncated(text)}`];
	}

	const text = contentText(message.content);
	const calls = message.content.flatMap((block) => (block.type === "toolCall" ? [toolCallText(block)] : []));

	return [...(text.length > 0 ? [`[Assistant]: ${text}`] : []), ...(calls.length > 0 ? [`[Assistant tool calls]: ${calls.join("; ")}`] : [])];
};

/** `messages` as the plain-text transcript pi-durable's stock summary reads: no system messages, thinking or images, and of each tool result over 2,000 characters its start and its end. */
const transcript = (messages: readonly Message[]): string => messages.flatMap(transcriptParts).join("\n\n");

/** A game run as its compaction summaries are told it: the objective, word for word, and the run's time (`summaryTime`) when a summary is asked for. */
export type GameRun = { readonly objective: string; readonly time: () => string };

/** The objective as the first message of a run states it. */
export const objectiveText = (objective: string): string => `Objective: ${objective}`;

/**
 * `messages` with the objective sent again, as a user message before the first message that is not a system message, when no user message states it: a stock
 * summary, which pi-durable's prompt writes for a coding assistant, may not keep the first message's objective word for word.
 */
export const pinObjective = (messages: readonly Message[], objective: string): readonly Message[] => {
	const text = objectiveText(objective);

	if (messages.some((message) => message.role === "user" && contentText(message.content).includes(text))) return messages;
	const at = messages.findIndex((message) => message.role !== "system");
	const first = messages[at];

	if (first === undefined) return messages;

	return [...messages.slice(0, at), { role: "user", content: [{ type: "text", text }], timestamp: first.timestamp }, ...messages.slice(at)];
};

/** The game summary's request for `messages`, the older part of a run: its system prompt and its one user message, the transcript and the game prompt. */
export type SummaryRequest = { readonly system: string; readonly prompt: string };

export const gameSummaryRequest = (messages: readonly Message[], objective: string, time: string): SummaryRequest => ({
	system: GAME_SUMMARY_SYSTEM,
	prompt: `<conversation>\n${transcript(messages)}\n</conversation>\n\n${gameSummaryPrompt(objective, time)}`,
});

/** The summarizer: the main loop's model or the run spec's `summary_alias`'s, at its effort, with the stock summary's answer limit, and the provider session of the conversation it summarizes. */
export type Summarizer = { readonly models: Models; readonly model: ModelRef; readonly effort: ThinkingLevel; readonly maxTokens: number; readonly sessionId?: string };

/**
 * A summary of `messages`, the older part of a game run's conversation, from the game prompt, which states the run's objective and its time; a decline
 * when the model gives no summary, so the compaction ends without one and the next turn over the threshold starts another.
 */
export const gameSummary = async (messages: readonly Message[], run: GameRun, summarizer: Summarizer, { abortSignal }: Context): Promise<{ summary: string } | { decline: true }> => {
	const model = summarizer.models.getModel(summarizer.model.provider, summarizer.model.modelId);

	if (model === undefined) return { decline: true };
	const now = Date.now();

	const options: SimpleStreamOptions = { cacheRetention: "none", maxTokens: summarizer.maxTokens, reasoning: summarizer.effort, sessionId: summarizer.sessionId };

	if (abortSignal !== undefined) options.signal = abortSignal;

	const request = gameSummaryRequest(messages, run.objective, run.time());

	const message = await summarizer.models.completeSimple(
		model,
		{
			messages: [
				{ role: "system", content: request.system, timestamp: now },
				{ role: "user", content: [{ type: "text", text: request.prompt }], timestamp: now },
			],
		},
		options,
	);

	const summary = contentText(message.content).trim();

	return message.stopReason === "stop" && summary.length > 0 ? { summary } : { decline: true };
};
