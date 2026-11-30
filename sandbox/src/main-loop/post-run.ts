import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { spanId } from "../trace.ts";
import type { LoopContext } from "./context.ts";
import { timed } from "./event-text.ts";
import { RUN_OVER } from "./prompts.ts";
import { aborting } from "./turn-trace.ts";

/** The bounds of the post-run turn: how long it may take, and how many output tokens its replies may use in all. */
export type PostRunLimits = { ms: number; outputTokens: number };

export const POST_RUN_LIMITS: PostRunLimits = { ms: 600_000, outputTokens: 60_000 };

/** How the post-run turn ended: the conversation ended its turn, a limit of `PostRunLimits` passed, or the run was stopped. */
type PostRunEnd = "turn-ended" | "time" | "tokens" | "stopped";

/** The post-run turn while it runs: its span, which its turns hang under, its limits, the output tokens its replies used, and its end once a limit passed. */
export type PostRunPhase = { span: string; limits: PostRunLimits; outputTokens: number; spent: PromiseWithResolvers<PostRunEnd> };

/** Counts the output tokens of a reply of the main conversation in the post-run turn, which ends once they reach its limit. */
export const spentOn = (phase: PostRunPhase, message: AssistantMessage): void => {
	phase.outputTokens += message.usage.output;

	if (phase.outputTokens >= phase.limits.outputTokens) phase.spent.resolve("tokens");
};

/**
 * The post-run turn, once the loop's intake stopped: closes game input, ends the forks, the task children and the turn in progress, and sends the main conversation
 * the end of the run as an event. It ends when the conversation ends its turn, at `limits`, or when `signal` aborts, and is one `phase` span `post-run` of the trace.
 */
export const postRunTurn = async (loop: LoopContext, limits: PostRunLimits, signal: AbortSignal): Promise<void> => {
	const { options, subagents } = loop;
	const { runtime } = options;
	const root = loop.root();

	await runtime.closeGame();
	await Promise.all([...subagents.forkConversations, ...[...subagents.tasks.values()].map((child) => child.conversation)].map((conversation) => aborting(loop, conversation)));
	await aborting(loop, root);
	const start = new Date().toISOString();
	const phase = { span: spanId(), limits, outputTokens: 0, spent: Promise.withResolvers<PostRunEnd>() };
	const stopped = Promise.withResolvers<PostRunEnd>();
	const timer = setTimeout(() => phase.spent.resolve("time"), limits.ms);
	const stop = () => stopped.resolve("stopped");

	loop.postRun = phase;
	signal.addEventListener("abort", stop, { once: true });

	if (signal.aborted) stop();

	try {
		await root.submit({ type: "input", content: timed(new Date().toISOString(), options.playedMs(0), RUN_OVER), requestId: "run-over" }, context);
		const ended = await Promise.race([root.waitForIdle(context).then((): PostRunEnd => "turn-ended"), phase.spent.promise, stopped.promise]);

		if (ended !== "turn-ended") await aborting(loop, root);
		await runtime.trace({
			execution: null,
			span: phase.span,
			parent: null,
			kind: "phase",
			name: "post-run",
			start,
			end: new Date().toISOString(),
			status: "ok",
			attrs: { ended, outputTokens: phase.outputTokens, limits },
		});
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", stop);
	}
};
