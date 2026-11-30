import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ACT_PROGRAM } from "./act.ts";
import { playTime } from "./bridge/play-time.ts";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Result } from "better-result";
import { ContainerExecutionEnv } from "./container-env.ts";
import { requestBytesOf } from "./ai-config.ts";
import { frameFormatOf } from "./frame-format.ts";
import { IMAGE_WINDOW } from "./image-window.ts";
import { brokerSocketAt, hostPath, type ImageRef, runLabel, workspaceUnder } from "./launcher.ts";
import { MainLoopNotOpened, openMainLoop, type SandboxEnv } from "./main-loop.ts";
import { POST_RUN_LIMITS, type PostRunLimits } from "./main-loop/post-run.ts";
import { subagentPrompt, systemPrompt } from "./main-loop/prompts.ts";
import type { ToolName } from "./tool-names.ts";
import type { Manifest, RunAbout } from "./manifest.ts";
import { TOOL_NAMES } from "./tool-names.ts";
import { type Runtime, type RunLayout, RuntimeFailed, type RuntimeOptions, startRuntime } from "./runtime.ts";
import { runSteps, type Step, type StepFailure } from "./steps.ts";
import { openIdleClock } from "./idle.ts";
import type { Milestone } from "./run-facts.ts";
import type { Team } from "./team.ts";
import type { Json } from "./trace.ts";
import type { CompactionSettings } from "../../liveeval/src/run-spec.ts";

/**
 * A run of the programming agent: its objective, the alias of its main loop's model, its time cap in seconds of play, its set and the tools disabled
 * in its main conversation. The time cap stands still while the run is paused, for a rate limit (`rateLimitPolicy`) or a control outage. `postRun` bounds the post-run turn; `POST_RUN_LIMITS` unless given.
 */
export type AgentRun = Omit<RuntimeOptions, "about" | "onRateLimitGiveUp" | "spendCapUsd" | "carriedWorkspace"> & {
	/** What all the run's model calls may cost in all, in US dollars at list prices; when it is reached the run ends as `spend-capped`. */
	spendCapUsd: number;
	objective: string;
	/** The objective's milestones, which nudges report on (`Milestone`); none for a free play objective. */
	milestones?: readonly Milestone[];
	model: string;
	seconds: number;
	set: Manifest["set"];
	disabled: readonly ToolName[];
	/** The run spec's compaction thresholds, over `compactionFor`'s, and summary prompt (`game` where it names none). */
	compaction?: CompactionSettings;
	/** The run spec it was given, encoded, for the manifest. */
	spec?: Json;
	postRun?: PostRunLimits;
	startEnv?: (layout: RunLayout) => Promise<SandboxEnv>;
	startForkEnv?: (layout: RunLayout) => Promise<SandboxEnv>;
	/** The run this one continues, when it is a later segment of a run: `Continued`. */
	continued?: Continued;
};

/**
 * What a segment of a run carries from the one before it: why that one stopped, the time played in the segments before, the workspace the last one left
 * and its conversation as `carriedTranscript` wrote it. The segment's `seconds` and `spendCapUsd` are what the run has left; its pause allowance is the policy's afresh.
 */
export type Continued = { why: string; playedMs: number; workspace: string; transcript: string };

/**
 * One conversation's environment: a kept sandbox container on the run's workspace, SDK and selected broker socket, labelled with the run, with the team's shared folder when the run has a team
 * and with the run's library snapshot when it has one (`library`).
 */
export const containerEnv =
	(runsRoot: string, image: ImageRef, capability: "main" | "fork", team?: Team, library = false) =>
	async (layout: RunLayout): Promise<ContainerExecutionEnv> =>
		ContainerExecutionEnv.start(
			workspaceUnder(runsRoot, layout.workspace)
				.andThen((workspace) =>
					hostPath(layout.sdk).andThen((sdk) =>
						hostPath(layout.libraries).andThen((libraries) =>
							hostPath(layout.runLibrary).andThen((runLibrary) =>
								brokerSocketAt(capability === "main" ? layout.socket : layout.forkSocket).map((brokerSocket) => ({
									workspace,
									sdk,
									libraries,
									brokerSocket,
									image,
									shared: team?.shared,
									runLibrary: library ? runLibrary : undefined,
									run: runLabel(layout.dir),
								})),
							),
						),
					),
				)
				.unwrap(),
		);

/**
 * How a run of the programming agent ended: its time cap passed, its caller finished it, it was stopped, it was paused for rate limits for the policy's `maxPauseMs` in all, or its model calls reached the spend cap. `idleS` is the time in which nothing ran, in all, and `lastTurnS` when the main conversation's last reply came; both in seconds from the start of the run, up to its end.
 * `quietS` is the time the run was stopped, its turn ended and nothing of the agent's running, no bash command and no program connected to the broker, in seconds in all;
 * `nudges` is how many nudges the main conversation got at those stops.
 */
export type AgentOutcome = { ended: "time" | "finished" | "stopped" | "rate-limited" | "spend-capped"; idleS: number; quietS: number; lastTurnS: number | null; nudges: number };

/** The ends after which the main loop gets its post-run turn: the run is over, not cut short. A capped run's turn is sent only if its answer fits under the cap. */
const NATURAL_ENDS: ReadonlySet<AgentOutcome["ended"]> = new Set(["time", "finished", "spend-capped"]);

const seconds = (ms: number): number => Math.round(ms / 100) / 10;

/** What the manifest says of an agent run that the runtime cannot find out itself. */
const aboutOf = (options: AgentRun): RunAbout => ({
	harness: "programming-agent",
	objective: options.objective,
	set: options.set,
	mainModel: options.model,
	timeCapS: options.seconds,
	tools: { available: TOOL_NAMES, disabled: options.disabled },
	imageWindow: IMAGE_WINDOW,
	compaction: options.compaction ?? null,
	spec: options.spec ?? null,
});

/** The llm alias `name` of the run's model table, for `role`; throws when it is not one. */
const llmAlias = (ai: NonNullable<Runtime["ai"]>, name: string, role: string) => {
	const alias = ai.aliases[name];

	if (alias === undefined || alias.kind !== "llm") throw new Error(`the ${role} alias ${name} is not an llm alias of the AI configuration`);

	return alias;
};

/** The model that writes the compaction summaries, when the run spec names an alias for it. */
const summaryWriterOf = (ai: NonNullable<Runtime["ai"]>, writer: string | undefined) => {
	if (writer === undefined) return undefined;
	const alias = llmAlias(ai, writer, "compaction summaries'");

	return { model: { provider: alias.target.provider, modelId: alias.target.id }, alias: writer, effort: alias.effort };
};

/**
 * `agent`: starts a runtime and the main loop, starts its first turn with the start of the run, which states the objective, and stops both at the time cap, counted outside the run's pause, on `finish` or `stop`,
 * when the run's rate-limit pause is given up on. After the time cap or `finish` the main loop first has its post-run turn (`MainLoop.postRun`), which `stop` cuts short.
 * Whatever fails after the runtime started, every cleanup step of what had opened runs, the main loop's first, and `failures` names those that failed.
 * `onStarted` gets `finish` and `stop`.
 */
export const runAgent = async (
	options: AgentRun,
	onStarted: (control: { finish: () => void; stop: () => void }) => void = () => undefined,
): Promise<Result<{ layout: RunLayout; outcome: AgentOutcome; failures: StepFailure[] }, RuntimeFailed>> => {
	const { promise: ended, resolve: end } = Promise.withResolvers<AgentOutcome["ended"]>();
	const stopping = new AbortController();
	const playedBefore = options.continued?.playedMs ?? 0;
	const limit = playTime(options.seconds * 1000, options.clock, () => end("time"));
	const playedMs = (agoMs?: number): number => playedBefore + limit.playedMs(agoMs);

	const runtime = await startRuntime({
		...options,
		about: aboutOf(options),
		onRateLimitGiveUp: () => end("rate-limited"),
		spendCapUsd: options.spendCapUsd,
		carriedWorkspace: options.continued?.workspace,
	});

	if (runtime.isErr()) return Result.err(runtime.error);
	const { layout, ai, spend } = runtime.value;
	const unlistenPause = runtime.value.pause.listen((paused) => (paused ? limit.pause() : limit.resume()));

	if (runtime.value.pause.paused()) limit.pause();

	void spend.capped.then(() => end("spend-capped"));
	const opened: Step[] = [];
	const idle = openIdleClock();
	const starting = idle.begin();
	const startedAt = Date.now();
	const stop = async (outcome: Json, earlier: readonly StepFailure[] = []): Promise<StepFailure[]> => runtime.value.stop(outcome, [...earlier, ...(await runSteps(opened.toReversed()))]);

	try {
		if (ai === null) throw new Error(`the main loop's model alias ${options.model} is not an llm alias of the AI configuration`);

		const alias = llmAlias(ai, options.model, "main loop's model");
		const summaryWriter = summaryWriterOf(ai, options.compaction?.summary_alias);
		const startEnv = options.startEnv ?? containerEnv(options.runsRoot, options.image, "main", options.team, options.library !== undefined);
		const startForkEnv = options.startForkEnv ?? containerEnv(options.runsRoot, options.image, "fork", options.team, options.library !== undefined);
		const folders = { wiki: options.wikiDirectory !== undefined, library: options.library !== undefined };
		const storage = await openNodeSqliteStorage(layout.session);

		opened.push({ name: "session store", run: () => storage.close(BACKGROUND_CONTEXT) });

		const loop = await openMainLoop({
			runtime: runtime.value,
			storage,
			models: ai.models,
			model: { provider: alias.target.provider, modelId: alias.target.id },
			alias: options.model,
			effort: alias.effort,
			instructions: systemPrompt(options.set.player, options.team, folders),
			subagentInstructions: subagentPrompt(options.set.player, folders),
			disabled: options.disabled,
			startEnv: () => startEnv(layout),
			startForkEnv: () => startForkEnv(layout),
			activity: idle,
			playedMs,
			segmentPlayedMs: () => limit.playedMs(),
			leftMs: () => options.seconds * 1000 - limit.playedMs(),
			compaction: options.compaction,
			player: options.set.player,
			milestones: options.milestones,
			team: options.team?.roster.map((member) => member.name),
			objective: options.objective,
			summaryWriter,
			requestBytes: requestBytesOf(alias.route),
			bashWaitMs: options.bashWaitMs,
			frameFormat: frameFormatOf(options.frameFormat),
			stateDump: options.stateDump,
			nudgePacing: options.nudgePacing,
			frames: options.frames,
			act: options.act === true ? ACT_PROGRAM : undefined,
		});

		opened.push({ name: "main loop", run: loop.stop });
		limit.start();
		onStarted({
			finish: () => end("finished"),
			stop: () => {
				end("stopped");
				stopping.abort();
			},
		});
		await loop.deliver(
			options.continued === undefined
				? { kind: "run-started", objective: options.objective, seconds: options.seconds }
				: { kind: "run-continued", objective: options.objective, leftSeconds: options.seconds, why: options.continued.why, transcript: options.continued.transcript },
		);
		starting();

		const why = await Promise.race([
			ended,
			runtime.value.failure.then((error): never => {
				throw error;
			}),
		]);

		unlistenPause();
		limit.pause();
		const lastTurnAt = loop.lastTurnAt();

		const outcome: AgentOutcome = {
			ended: why,
			idleS: seconds(idle.idleMs()),
			quietS: seconds(loop.stoppedMs()),
			lastTurnS: lastTurnAt === null ? null : seconds(lastTurnAt.getTime() - startedAt),
			nudges: loop.nudges(),
		};

		idle.stop();

		const postRun = NATURAL_ENDS.has(outcome.ended) ? await runSteps([{ name: "post-run", run: () => loop.postRun(options.postRun ?? POST_RUN_LIMITS, stopping.signal) }]) : [];

		return Result.ok({ layout, outcome, failures: await stop(outcome, postRun) });
	} catch (error) {
		unlistenPause();
		limit.pause();
		idle.stop();
		const message = error instanceof Error ? error.message : String(error);
		const failures = await stop({ failed: message }, error instanceof MainLoopNotOpened ? error.failures.map(({ step, message }) => ({ step: `main loop: ${step}`, message })) : []);

		return Result.err(new RuntimeFailed({ message: [message, ...failures.map(({ step, message }) => `${step}: ${message}`)].join("; ") }));
	}
};
