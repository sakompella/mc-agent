import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Result } from "better-result";
import { type MainLoop, openMainLoop, systemPrompt, type ToolName } from "./main-loop.ts";
import type { Manifest } from "./manifest.ts";
import { type RunLayout, RuntimeFailed, type RuntimeOptions, startRuntime } from "./runtime.ts";

/** A run of the programming agent: its objective, the alias of its main loop's model, its time cap in seconds, its set and the tools disabled in its main conversation. */
export type AgentRun = Omit<RuntimeOptions, "about"> & { objective: string; model: string; seconds: number; set: Manifest["set"]; disabled: readonly ToolName[] };

/** The AI configuration of an `agent` run given none: the main loop's alias `main`. */
export const DEFAULT_AI_CONFIG = { aliases: { main: { route: "claude", model: "claude-sonnet-5-5" } } } as const;

/** How a run of the programming agent ended: its time cap passed, or it was stopped. */
export type AgentOutcome = { ended: "time" | "stopped" };

/**
 * `agent`: starts a runtime and the main loop, gives the main loop the objective as the first user message, and stops both at the time cap or on `stop`.
 * `onStarted` gets the main loop's `deliver`, for user messages, and `stop`.
 */
export const runAgent = async (options: AgentRun, onStarted: (control: { deliver: MainLoop["deliver"]; stop: () => void }) => void = () => undefined): Promise<Result<{ layout: RunLayout; outcome: AgentOutcome }, RuntimeFailed>> => {
	const runtime = await startRuntime({ ...options, about: { harness: "programming-agent", objective: options.objective, set: options.set, mainModel: options.model, timeCapS: options.seconds } });

	if (runtime.isErr()) return Result.err(runtime.error);
	const { layout, ai } = runtime.value;
	const alias = ai?.aliases[options.model];

	if (ai === null || alias === undefined || alias.kind !== "llm") {
		const message = `the main loop's model alias ${options.model} is not an llm alias of the AI configuration`;

		await runtime.value.stop({ failed: message });

		return Result.err(new RuntimeFailed({ message }));
	}

	const storage = await openNodeSqliteStorage(layout.session);

	const loop = await openMainLoop({
		runtime: runtime.value,
		storage,
		models: ai.models,
		model: { provider: alias.target.provider, modelId: alias.target.id },
		alias: options.model,
		instructions: systemPrompt({ player: options.set.player, aliases: ai.aliases }),
		disabled: options.disabled,
	});

	const { promise: ended, resolve: end } = Promise.withResolvers<AgentOutcome>();
	const timer = setTimeout(() => end({ ended: "time" }), options.seconds * 1000);

	onStarted({ deliver: loop.deliver, stop: () => end({ ended: "stopped" }) });
	await loop.deliver({ kind: "user", text: options.objective });
	const outcome = await ended;

	clearTimeout(timer);
	await loop.stop();
	await storage.close(BACKGROUND_CONTEXT);
	await runtime.value.stop(outcome);

	return Result.ok({ layout, outcome });
};
