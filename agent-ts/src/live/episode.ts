import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { JsonValue } from "@earendil-works/chord";
import { type AssistantMessage, createModels, Type } from "@earendil-works/pi-ai";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Value } from "typebox/value";
import { systemClock } from "../../../sandbox/src/bridge/clock.ts";
import { context as background } from "../controller.ts";
import { CLAUDE_PROVIDER, type ClaudeEndpoint, claudeProvider, HAIKU_MEDIUM, type ModelSpec, OPUS_MEDIUM, SONNET_LOW, SONNET_MEDIUM, thinkingFields } from "../../../sandbox/src/models/claude.ts";
import { FrameStore } from "../frames.ts";
import { bootId, commandId, type Instant, sessionId, text } from "../../../sandbox/src/bridge/ids.ts";
import { REPO_ROOT } from "../../../sandbox/src/models/paths.ts";
import { carefulMovement, carefulReview } from "../policy/careful.ts";
import { classifierPolicy } from "../policy/classifier.ts";
import { scanHandsBack } from "../policy/scan-hands-back.ts";
import { deciderFlashModel, deciderModel, deciderProvider, mercuryModel } from "../../../sandbox/src/models/decider.ts";
import { sonnetGui } from "../policy/gui-sonnet.ts";
import { haikuMockModel, haikuMockProvider } from "../policy/haiku-mock.ts";
import type { ActionMode, ControllerPath, WorldPath } from "../../../sandbox/src/bridge/domain.ts";
import type { CallUsage } from "../../../sandbox/src/models/wire.ts";
import { type ControlPolicy, type GuiPolicy, INSTINCT_CHOICE_SET, type PolicyResult, type ReviewPolicy } from "../policy/policy.ts";
import { RunRecorder, runDirectory } from "../recorder.ts";
import { RATE_LIMIT_POLICY, rateLimitedFetch } from "../../../sandbox/src/models/rate-limit.ts";
import { playTime } from "../../../sandbox/src/bridge/play-time.ts";
import { inModelCall, tracedFetch } from "../../../sandbox/src/models/trace.ts";
import { AgentRuntime } from "../runtime.ts";
import { readStanding } from "../standing.ts";
import type { Ahead, GridFrom } from "../../../sandbox/src/bridge/height-grid.ts";
import { BridgePort, type PngLevel, type ReadRefusal } from "../../../sandbox/src/bridge/bridge-port.ts";
import { pixelAnalyzer } from "./pixels.ts";
import { type CallCost, StepLog, type StepUsage } from "./steps.ts";

/** Resolve the convenience aliases; other model ids pass through to the endpoint unchanged. */
export function mindSpec(mind: string): ModelSpec {
	switch (mind) {
		case "opus":
			return OPUS_MEDIUM;
		case "sonnet":
			return SONNET_MEDIUM;
		default:
			return { ...OPUS_MEDIUM, id: mind };
	}
}

export const ACTION_MODES = ["cruise", "careful"] as const satisfies readonly ActionMode[];

/** Instinct, in cruise: the Decider (ADR-0019), Decider Flash or Mercury Decide on the same service, or the Haiku classifier mock as the stand-in. */
export const INSTINCT_BACKENDS = ["decider", "decider-flash", "mercury", "haiku"] as const;

export type InstinctBackend = (typeof INSTINCT_BACKENDS)[number];

/** Movement, in careful: Sonnet 5.5 or Haiku 5.5, each with adaptive thinking at medium effort. */
export const MOVEMENT_BACKENDS = ["sonnet", "haiku"] as const;

export type MovementBackend = (typeof MOVEMENT_BACKENDS)[number];

export const movementSpec = (movement: MovementBackend): ModelSpec => (movement === "sonnet" ? SONNET_MEDIUM : HAIKU_MEDIUM);

/**
 * How an episode ended, as the last stdout line says it: the agent claimed it was done, the time ran out, someone stopped it, or the run
 * was paused for model refusals for the whole rate-limit bound (`rate-limit.ts`).
 */
export type EpisodeOutcome = "reached" | "time" | "stopped" | "rate-limited";

/** The opening message for a liveeval episode: the objective, and how to say it is done. */
export const objectiveOpening = (objective: string): string => `${objective}. When you have done it, say so with say and set claim.`;

export type EpisodeOptions = {
	/** The task of a liveeval episode, which ends when the agent claims it is done. Null for an open session, which a claim does not end. */
	objective: string | null;
	/** The opening message, or "" for none. A liveeval episode's is `objectiveOpening(objective)`. */
	opening: string;
	/** The time limit, in seconds of play: time paused for a rate limit does not count. */
	seconds: number;
	/** The run ends as rate-limited once it has been paused for rate limits this long in all. */
	maxPauseMinutes: number;
	/** The step log liveeval reads. Default: `steps.jsonl` in the run directory. */
	log: string | null;
	/** The mind's backend. */
	mind: string;
	/** The action mode the run starts in. */
	actionMode: ActionMode;
	/** Instinct's backend, used in cruise. */
	instinct: InstinctBackend;
	/** Movement's backend, used in careful. */
	movement: MovementBackend;
	/** Where every Claude call goes. Resolved at startup, so a missing variable is a plain error before the episode starts. */
	endpoint: ClaudeEndpoint;
	/** Ask the mod for its height grid and put it beside the pictures in both models' requests. Off by default; the manifest records it. */
	heightGrid: boolean;
	/** With the height grid, each cell also carries the name of what the rays met on top of its column (ADR-0030). On by default with `heightGrid`; the manifest records it. */
	gridNames: boolean;
	/** With the height grid, how many cells ahead it asks the mod for, 5 to 10 (`--grid-ahead`). Needs `heightGrid`. Null: the mod's 5, and the manifest records null. */
	gridAhead: Ahead | null;
	/** First forward rank of the height grid, 1 by default or 0 for the own-column experiment. */
	gridFrom: GridFrom;
	/** The same for the crosshair target (`--crosshair`): the block, fluid or entity under it, by name, with its distance up to 12 blocks. */
	crosshair: boolean;
	/** The same for the entities in view (`--entities`): kind, where on the screen and distance up to 12 blocks. */
	entities: boolean;
	/** A test switch (`--stop-hands-back`): when instinct chooses stop, it hands the instruction back to the mind, which then sees the picture, instead of staying in place under it. Off by default; the manifest records it. */
	stopHandsBack: boolean;
	/** A test switch (`--scan-hands-back DEGREES`): after the controllers have asked to turn the camera this far under one instruction without walking, the next turn is a hand-back to the mind instead. Null is off, the default; the manifest records it. */
	scanHandsBackDegrees: number | null;
	/** Optional mind observation cadence in seconds; null disables it. */
	mindObserveSeconds: number | null;
	/** Opt-in general search guidance in the mind standing text. No automatic actions or observations. */
	searchGuidance: boolean;
	/** A test switch (`--look-around`): the mind gets the `look_around` tool, which turns the camera right 90 degrees four times and returns a picture after each turn. Off by default; the manifest records it. */
	lookAround: boolean;
	/** A test switch (`--reconsider-ends-turn`): a successful `reconsider` ends the mind's turn, as an async tool does, instead of letting it call again. Off by default; the manifest records it. */
	reconsiderEndsTurn: boolean;
	/** The frame PNG's zlib level (`--png-level`), or null for the mod's default (level 1). The manifest records it. */
	pngLevel: PngLevel | null;
	bridgeUrl: string;
	tokenFile: string;
	argv: readonly string[];
};

const effortOf = (spec: ModelSpec): string => (spec.thinking.kind === "adaptive" ? spec.thinking.effort : "off");

const PROFILE = { name: text("lamo", 60), about: text("A curious character who likes exploring and building.", 120) };

/** A call's input count already holds its cache reads, so the step reports none separately and `log_stats` counts each token once. */
const stepUsage = (usage: CallUsage | null): StepUsage | null => (usage === null ? null : { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens, cache_read_input_tokens: 0 });

const LabelledContext = Type.Object({ label: Type.String({ minLength: 1 }) });

/** The run context liveeval passes in `LAMO_RUN_CONTEXT`, a JSON object, or an empty one. */
function runContext(): { [key: string]: JsonValue } {
	const raw = process.env.LAMO_RUN_CONTEXT;

	if (raw === undefined || raw === "") return {};
	// SAFETY: JSON.parse yields JSON data; the check below keeps only an object.
	const parsed = JSON.parse(raw) as JsonValue;

	return parsed !== null && !Array.isArray(parsed) && parsed instanceof Object ? parsed : {};
}

/** The costs of the controllers' calls by the frame they were asked about, for the step log. Bounded. */
class CallCosts {
	private readonly byFrame = new Map<string, CallCost>();

	set(path: ControllerPath, sha: string, cost: CallCost): void {
		this.byFrame.set(`${path}:${sha}`, cost);

		for (const oldest of this.byFrame.keys()) {
			if (this.byFrame.size <= 256) break;
			this.byFrame.delete(oldest);
		}
	}

	get(path: ControllerPath, sha: string): CallCost | null {
		return this.byFrame.get(`${path}:${sha}`) ?? null;
	}
}

const instinctModel = (instinct: InstinctBackend, claudeBaseUrl: string) => {
	switch (instinct) {
		case "decider":
			return deciderModel();
		case "decider-flash":
			return deciderFlashModel();
		case "mercury":
			return mercuryModel();
		case "haiku":
			return haikuMockModel(claudeBaseUrl);
	}
};

/**
 * One live run. A liveeval episode has an objective, sent as the opening message, and ends at the time limit, when the agent claims it is
 * done, or on SIGINT or SIGTERM. An open session has no objective and ends only at the time limit or on a signal. While a model refusal
 * is waited out the run is paused: every key is released, no controller decides, the time limit stops, and `rate-limit-wait` and
 * `rate-limit-resume` events say so, for the evaluator to freeze the game. Paused for `maxPauseMinutes` in all, the run ends. In both, every chat
 * message the game client receives reaches the agent once as a chat event. Every key is released at the end. The run directory gets the manifest, every model
 * call, the session events, the frames the decisions used and the agent's own sqlite store.
 */
export async function runEpisode(options: EpisodeOptions): Promise<EpisodeOutcome> {
	const { endpoint } = options;
	const context = runContext();
	const label = Value.Check(LabelledContext, context) ? context.label : options.objective === null ? "session" : "async";
	const dir = runDirectory(REPO_ROOT, label);
	const stepsFile = options.log ?? join(dir, "steps.jsonl");
	const instinctName = options.instinct === "haiku" ? "haiku-mock" : options.instinct;
	const movementModel = movementSpec(options.movement);
	const mindModel = mindSpec(options.mind);

	const recorder = new RunRecorder(dir, label, {
		schema: 1,
		run_id: basename(dir),
		harness: "agent-ts-async",
		label,
		objective: options.objective,
		opening: options.opening,
		outcome: null,
		steps: null,
		argv: [...options.argv],
		limits: { seconds: options.seconds },
		mind: options.mind,
		model: { id: mindModel.id, request_fields: { ...thinkingFields(mindModel.thinking) } },
		action_mode: options.actionMode,
		instinct: options.instinct,
		movement: options.movement,
		controllers: { instinct: instinctName, movement: `${movementModel.id} ${effortOf(movementModel)}`, review: `${movementModel.id} ${effortOf(movementModel)}`, gui: `${SONNET_LOW.id} ${effortOf(SONNET_LOW)}` },
		height_grid: options.heightGrid,
		height_grid_names: options.gridNames,
		height_grid_ahead: options.gridAhead,
		height_grid_from: options.gridFrom,
		crosshair: options.crosshair,
		entities: options.entities,
		stop_hands_back: options.stopHandsBack,
		scan_hands_back_degrees: options.scanHandsBackDegrees,
		mind_observe_seconds: options.mindObserveSeconds,
		search_guidance: options.searchGuidance,
		look_around: options.lookAround,
		reconsider_ends_turn: options.reconsiderEndsTurn,
		png_level: options.pngLevel,
		context,
	});

	const trace = recorder.trace();
	let claimed = false;
	let rateLimited = false;
	let wake: () => void = () => undefined;

	const ended = new Promise<void>((resolve) => {
		wake = resolve;
	});

	const limit = playTime(options.seconds * 1000, systemClock, wake);
	let pauses = 0;

	const send = rateLimitedFetch(
		tracedFetch(trace),
		{
			onPause: () => {
				limit.pause();
				pauses += 1;
				void runtime.send({ kind: "pause", id: commandId(`rate-limit-pause-${pauses}`) }).catch(() => undefined);
			},
			onWait: ({ service, status, waitMs, retryAfterMs }) => recorder.event("rate-limit-wait", { service, status, wait_ms: waitMs, retry_after_ms: retryAfterMs }),
			onResume: (pausedMs) => {
				recorder.event("rate-limit-resume", { paused_ms: Math.round(pausedMs) });
				void runtime.send({ kind: "resume", id: commandId(`rate-limit-resume-${pauses}`) }).catch(() => undefined);
				limit.resume();
			},
			onGiveUp: ({ service, status }) => {
				recorder.event("rate-limit-give-up", { service, status });
				console.error(`paused for rate limits for ${options.maxPauseMinutes} min in all, the last ${service} (HTTP ${status}): ending the run as rate-limited`);
				rateLimited = true;
				wake();
			},
		},
		{ trace, policy: { ...RATE_LIMIT_POLICY, maxPauseMs: options.maxPauseMinutes * 60_000 } },
	);

	const models = createModels();
	models.setProvider(claudeProvider(endpoint, trace, mindModel.id, send));
	models.setProvider(options.instinct === "haiku" ? haikuMockProvider({ endpoint, fetch: send }) : deciderProvider({ fetch: send }));
	const store = new FrameStore();
	const readFrame = (image: Parameters<FrameStore["read"]>[0]) => store.read(image).unwrapOr(new Uint8Array());
	const costs = new CallCosts();
	const saved = new Set<string>();

	const saveFrame = (image: Parameters<FrameStore["read"]>[0]): void => {
		if (saved.has(image.sha256)) return;
		const bytes = store.read(image);

		if (bytes.isErr()) return;
		saved.add(image.sha256);
		recorder.saveFrame(bytes.value);
	};

	const scanning = options.scanHandsBackDegrees === null ? <R extends PolicyResult>(policy: ControlPolicy<R>): ControlPolicy<R> => policy : scanHandsBack(options.scanHandsBackDegrees);
	const inner = scanning(carefulMovement({ readFrame, endpoint, spec: movementModel, fetch: send }));
	const innerInstinct = scanning(classifierPolicy({ models, model: instinctModel(options.instinct, endpoint.baseUrl), readFrame, timeoutMs: 5000, choices: INSTINCT_CHOICE_SET, stopHandsBack: options.stopHandsBack }));

	/** A world path's policy, with every call recorded with its latency, its usage and cost when the service reported them, even for a failed call. */
	const recorded = <R extends PolicyResult>(path: WorldPath, service: string, policy: ControlPolicy<R>): ControlPolicy<R> => ({
		async propose(packet, signal) {
			const started = performance.now();
			const result = await inModelCall(trace, service, packet.image.sha256, () => policy.propose(packet, signal));
			const latencyMs = Math.round(performance.now() - started);
			const usage = result.isOk() ? result.value.usage : (result.error.usage ?? null);
			costs.set(path, packet.image.sha256, { latencyMs, usage: stepUsage(usage) });
			saveFrame(packet.image);
			recorder.call({ service, frame: packet.image.sha256, instruction: packet.instruction, screen: packet.screen, height_grid: packet.heightGrid, crosshair: packet.crosshair, entities: packet.entities, frame_age_ms: packet.ageMs, latency_ms: latencyMs, usage, result: result.isOk() ? result.value : null, error: result.isErr() ? { why: result.error.why, message: result.error.message } : null });

			return result;
		},
	});

	const movement = recorded("movement", `movement-careful-${options.movement}`, inner);
	const instinct = recorded("instinct", `instinct-${instinctName}`, innerInstinct);

	const innerReview = carefulReview({ readFrame, endpoint, spec: movementModel, fetch: send });

	/** Movement's review of cruise, every call recorded under a service that says so. A review makes no step, so its cost goes to no step. */
	const reviewService = `movement-review-${options.movement}`;

	const review: ReviewPolicy = {
		async review(packet, signal) {
			const started = performance.now();
			const result = await inModelCall(trace, reviewService, packet.image.sha256, () => innerReview.review(packet, signal));
			const latencyMs = Math.round(performance.now() - started);
			saveFrame(packet.image);
			recorder.call({
				service: reviewService,
				frame: packet.image.sha256,
				instruction: packet.instruction,
				screen: packet.screen,
				height_grid: packet.heightGrid,
				crosshair: packet.crosshair,
				entities: packet.entities,
				damage: packet.damage,
				frame_age_ms: packet.ageMs,
				latency_ms: latencyMs,
				usage: result.isOk() ? result.value.usage : (result.error.usage ?? null),
				result: result.isOk() ? result.value : null,
				error: result.isErr() ? { why: result.error.why, message: result.error.message } : null,
			});

			return result;
		},
	};

	const innerGui = sonnetGui({ readFrame, endpoint, fetch: send });

	const guiService = "gui-sonnet-low";

	const gui: GuiPolicy = {
		async propose(packet, signal) {
			const started = performance.now();
			const result = await inModelCall(trace, guiService, packet.image.sha256, () => innerGui.propose(packet, signal));
			const latencyMs = Math.round(performance.now() - started);
			costs.set("gui", packet.image.sha256, { latencyMs, usage: stepUsage(result.isOk() ? result.value.usage : null) });
			saveFrame(packet.image);
			recorder.call({ service: guiService, frame: packet.image.sha256, instruction: packet.instruction, screen_text: packet.screenText, frame_age_ms: packet.ageMs, latency_ms: latencyMs, result: result.isOk() ? result.value : null, error: result.isErr() ? { why: result.error.why, message: result.error.message } : null });

			return result;
		},
	};

	const wallOffset = Date.now() - systemClock.now();
	const steps = new StepLog(stepsFile, (at: Instant) => wallOffset + at, (path, sha) => costs.get(path, sha));

	const onReply = (message: AssistantMessage): void => {
		const latencyMs = message.durationMs ?? 0;
		steps.reply({ latencyMs, usage: { input_tokens: message.usage.input + message.usage.cacheWrite, output_tokens: message.usage.output, cache_read_input_tokens: message.usage.cacheRead } });
		const tools = message.content.flatMap((block) => (block.type === "toolCall" ? [{ name: block.name, arguments: block.arguments }] : []));
		const said = message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
		const thinking = message.content.flatMap((block) => (block.type === "thinking" ? [block.thinking] : []));
		recorder.call({ service: "mind", model: message.model, latency_ms: latencyMs, stop_reason: message.stopReason, error: message.errorMessage ?? null, usage: message.usage, thinking_level: message.providerThinkingLevel ?? null, tool_calls: tools, text: said, thinking });
	};

	const refusedRead = ({ path, query, status }: ReadRefusal): void => {
		console.error(`the mod refused GET ${path}${query} (${status}): it may be older than this run's switches (--grid-names, --grid-ahead, --grid-from); this read is not asked again, so the run goes on without it`);
		recorder.event("read_refused", { path, query, status });
	};

	const port = new BridgePort({ baseUrl: options.bridgeUrl, token: readFileSync(options.tokenFile, "utf8").trim(), clock: systemClock, heightGrid: options.heightGrid, gridNames: options.gridNames, gridAhead: options.gridAhead, gridFrom: options.gridFrom, crosshair: options.crosshair, entities: options.entities, pngLevel: options.pngLevel, trace, onRefusedRead: refusedRead, onControlLost: (session) => recorder.event("control_lost", { session }) });

	await port.warmReads();

	const runtime = await AgentRuntime.open({
		port,
		clock: systemClock,
		storage: await openNodeSqliteStorage(join(dir, "session.sqlite")),
		models,
		model: { provider: CLAUDE_PROVIDER, modelId: mindModel.id },
		actionMode: options.actionMode,
		instinct,
		movement,
		review,
		gui,
		analyzer: pixelAnalyzer(),
		store,
		session: sessionId("live"),
		profile: PROFILE,
		standing: readStanding(options.searchGuidance),
		opening: options.opening,
		processBoot: bootId(`live-${Date.now().toString(36)}`),
		mindObserveMs: options.mindObserveSeconds === null ? null : options.mindObserveSeconds * 1000,
		lookAround: options.lookAround,
		reconsiderEndsTurn: options.reconsiderEndsTurn,
		onSay: (said) => {
			recorder.event("say", { text: said });
			console.error(`lamo says: ${said}`);
		},
		onClaim: (claim) => {
			recorder.event("claim", { text: claim });

			if (options.objective === null) return;
			claimed = true;
			wake();
		},
		onRefusal: (refusal) => {
			steps.onRefusal(refusal);
			recorder.event("refused", { path: refusal.path, intent: refusal.proposal?.intent ?? null, reason: refusal.reason });
		},
		onError: (error) => {
			recorder.event("error", { error });
			console.error(`error: ${error}`);
		},
		onEvent: (event) => {
			steps.onEvent(event);

			if (event.kind === "decision-started") saveFrame(event.observation.image);
			recorder.event(event.kind, { event });
		},
		onReply,
	});

	let stopped = false;

	const stop = (signal: string) => () => {
		console.error(`${signal}: stopping and releasing every key`);
		stopped = true;
		wake();
	};

	process.on("SIGINT", stop("SIGINT"));
	process.on("SIGTERM", stop("SIGTERM"));

	const started = await runtime.start();

	if (started.isErr()) {
		await port.close();
		recorder.end("failed", { error: started.error.message });
		await runtime.controller.close();
		throw new Error(`the bridge did not start: ${started.error.message}`);
	}

	console.error(`run: ${dir}\nmind: ${options.mind}\naction mode: ${runtime.state.control.actionMode} (instinct ${options.instinct}, movement ${options.movement})\nscreen state from the mod: ${runtime.state.screen.hud === null ? "not reported" : "reported"}\nheight grid: ${options.heightGrid ? "on" : "off"}\nheight grid names: ${options.gridNames ? "on" : "off"}\nheight grid ahead: ${options.gridAhead ?? "mod default"}\nheight grid from: ${options.gridFrom}\ncrosshair: ${options.crosshair ? "on" : "off"}\nentities: ${options.entities ? "on" : "off"}\nstop hands back: ${options.stopHandsBack ? "on" : "off"}\nscan hands back: ${options.scanHandsBackDegrees ?? "off"}\nlook around: ${options.lookAround ? "on" : "off"}\nreconsider ends turn: ${options.reconsiderEndsTurn ? "on" : "off"}\npng level: ${options.pngLevel ?? "mod default"}`);

	limit.start();
	await ended;
	const outcome: EpisodeOutcome = stopped ? "stopped" : rateLimited ? "rate-limited" : claimed ? "reached" : "time";
	await runtime.shutdown();
	await port.close();
	await runtime.controller.root.abort(background, { background: true }).catch(() => undefined);
	await runtime.controller.close().catch(() => undefined);
	recorder.end("finished", { outcome, steps: steps.count });

	return outcome;
}
