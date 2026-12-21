import { defineTool } from "@earendil-works/pi-durable";
import { ACT_DESCRIPTION, ACT_TIMEOUT_MS, ActArgs, openActs } from "../act.ts";
import type { LoopContext } from "./context.ts";
import { type ToolDone, traced } from "./tool-call.ts";

/** The act tool: the main conversation's way to sense and act several times a second, with no new process per call (`openActs`), in the warm runtime of the run's `act` program. */
export const openActTool = (loop: LoopContext, program: string) => {
	const acts = openActs(program);

	return defineTool({
		name: "act",
		description: ACT_DESCRIPTION,
		parameters: ActArgs,
		executionMode: "sequential",
		execute: (args, api, { abortSignal }) =>
			traced(
				loop,
				"act",
				async (span): Promise<ToolDone> => {
					if (api.conversationId !== loop.root().id) return { text: "Only the main agent can use act.", ok: false };

					const answer = await acts.run(args.code, {
						env: await loop.currentEnv(),
						span,
						timeoutMs: (args.timeout ?? ACT_TIMEOUT_MS / 1000) * 1000,
						signal: abortSignal,
						stateAfter: loop.options.stateDump === true,
					});

					if (answer.kind === "failed") return { text: answer.message, ok: false, attrs: { started: answer.started, error: answer.message } };

					loop.options.runtime.executions.warmAct(span, program);
					const { reply } = answer;
					const head = `act ${reply.act}: ${reply.ok ? "ok" : "threw"} in ${reply.ms} ms`;
					const text = [head, reply.result, reply.output === "" ? "" : `Output:\n${reply.output}`].filter((part) => part !== "").join("\n");

					return {
						text: loop.states.stated(text, reply.state, api.conversationId),
						ok: reply.ok,
						attrs: { act: reply.act, ms: reply.ms, started: answer.started },
					};
				},
				api.conversationId,
			),
	});
};
