import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { playTime } from "./bridge/play-time.ts";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Result } from "better-result";
import { ContainerExecutionEnv } from "./container-env.ts";
import { brokerSocketAt, hostPath, type ImageRef, workspaceUnder } from "./launcher.ts";
import { type MainLoop, openMainLoop, type SandboxEnv, systemPrompt, type ToolName } from "./main-loop.ts";
import type { Manifest } from "./manifest.ts";
import { TOOL_NAMES } from "./tool-names.ts";
import { type RunLayout, RuntimeFailed, type RuntimeOptions, startRuntime } from "./runtime.ts";

/**
 * A run of the programming agent: its objective, the alias of its main loop's model, its time cap in seconds of play, its set and the tools disabled
 * in its main conversation. The time cap stands still while the run is paused for a rate limit (`rateLimitPolicy`).
 */
export type AgentRun = Omit<RuntimeOptions, "about" | "onRateLimit"> & { objective: string; model: string; seconds: number; set: Manifest["set"]; disabled: readonly ToolName[]; startEnv?: (layout: RunLayout) => Promise<SandboxEnv>; startForkEnv?: (layout: RunLayout) => Promise<SandboxEnv> };

/** One conversation's environment: a kept sandbox container on the run's workspace, docs, SDK and selected broker socket. */
export const containerEnv =
	(runsRoot: string, image: ImageRef, capability: "main" | "fork") =>
	async (layout: RunLayout): Promise<ContainerExecutionEnv> =>
		ContainerExecutionEnv.start(workspaceUnder(runsRoot, layout.workspace).andThen((workspace) => hostPath(layout.docs).andThen((docs) => hostPath(layout.sdk).andThen((sdk) => brokerSocketAt(capability === "main" ? layout.socket : layout.forkSocket).map((brokerSocket) => ({ workspace, docs, sdk, brokerSocket, image }))))).unwrap());

/** The AI configuration of an `agent` run given none: the main loop's alias `main`. */
export { default as DEFAULT_AI_CONFIG } from "../ai-defaults.json";

/** How a run of the programming agent ended: its time cap passed, it was stopped, or it was paused for rate limits for the policy's `maxPauseMs` in all. */
export type AgentOutcome = { ended: "time" | "stopped" | "rate-limited" };

/**
 * `agent`: starts a runtime and the main loop, gives the main loop the objective as the first user message, and stops both at the time cap, on `stop`,
 * or when the run's rate-limit pause is given up on.
 * `onStarted` gets the main loop's `deliver`, for user messages, and `stop`.
 */
export const runAgent = async (options: AgentRun, onStarted: (control: { deliver: MainLoop["deliver"]; stop: () => void }) => void = () => undefined): Promise<Result<{ layout: RunLayout; outcome: AgentOutcome }, RuntimeFailed>> => {
	const { promise: ended, resolve: end } = Promise.withResolvers<AgentOutcome>();
	const limit = playTime(options.seconds * 1000, options.clock, () => end({ ended: "time" }));

	const runtime = await startRuntime({
		...options,
		about: { harness: "programming-agent", objective: options.objective, set: options.set, mainModel: options.model, timeCapS: options.seconds, tools: { available: TOOL_NAMES, disabled: options.disabled } },
		onRateLimit: { pause: limit.pause, resume: limit.resume, giveUp: () => end({ ended: "rate-limited" }) },
	});

	if (runtime.isErr()) return Result.err(runtime.error);
	const { layout, ai } = runtime.value;
	const alias = ai?.aliases[options.model];

	if (ai === null || alias === undefined || alias.kind !== "llm") {
		const message = `the main loop's model alias ${options.model} is not an llm alias of the AI configuration`;

		await runtime.value.stop({ failed: message });

		return Result.err(new RuntimeFailed({ message }));
	}

	const startEnv = options.startEnv ?? containerEnv(options.runsRoot, options.image, "main");
	const storage = await openNodeSqliteStorage(layout.session);

	const opened = await Result.tryPromise(() =>
		openMainLoop({
			runtime: runtime.value,
			storage,
			models: ai.models,
			model: { provider: alias.target.provider, modelId: alias.target.id },
			alias: options.model,
			instructions: systemPrompt({ player: options.set.player, aliases: ai.aliases }),
			disabled: options.disabled,
			startEnv: () => startEnv(layout),
			startForkEnv: () => (options.startForkEnv ?? containerEnv(options.runsRoot, options.image, "fork"))(layout),
		}),
	);

	if (opened.isErr()) {
		const message = `the main loop did not open: ${String(opened.error)}`;

		await storage.close(BACKGROUND_CONTEXT);
		await runtime.value.stop({ failed: message });

		return Result.err(new RuntimeFailed({ message }));
	}

	const loop = opened.value;

	limit.start();
	onStarted({ deliver: loop.deliver, stop: () => end({ ended: "stopped" }) });
	await loop.deliver({ kind: "user", text: options.objective });
	const outcome = await ended;

	await loop.stop();
	await storage.close(BACKGROUND_CONTEXT);
	await runtime.value.stop(outcome);

	return Result.ok({ layout, outcome });
};
