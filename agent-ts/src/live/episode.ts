import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { JsonValue } from "@earendil-works/chord";
import { type AssistantMessage, createModels, Type } from "@earendil-works/pi-ai";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Value } from "typebox/value";
import { systemClock } from "../clock.ts";
import { context as background } from "../controller.ts";
import { CLAUDE_PROVIDER, type ClaudeEndpoint, claudeProvider, SONNET_LOW, SONNET_MEDIUM, thinkingFields } from "../claude.ts";
import { FrameStore } from "../frames.ts";
import { bootId, type Instant, messageId, sessionId, text } from "../ids.ts";
import { REPO_ROOT } from "../paths.ts";
import { classifierPolicy } from "../policy/classifier.ts";
import { deciderModel, deciderProvider } from "../policy/decider.ts";
import { sonnetGui } from "../policy/gui-sonnet.ts";
import { haikuMockModel, haikuMockProvider } from "../policy/haiku-mock.ts";
import type { CallUsage, ControlPolicy, GuiPolicy } from "../policy/policy.ts";
import { RunRecorder, runDirectory } from "../recorder.ts";
import { AgentRuntime } from "../runtime.ts";
import { readStanding } from "../standing.ts";
import { BridgePort } from "./bridge-port.ts";
import { OwnerInbox } from "./inbox.ts";
import { pixelAnalyzer } from "./pixels.ts";
import { type CallCost, StepLog, type StepUsage } from "./steps.ts";

export const MOVEMENT_BACKENDS = ["decider", "haiku"] as const;

export type MovementBackend = (typeof MOVEMENT_BACKENDS)[number];

/** How an episode ended, as the last stdout line says it: the agent claimed it was done, the time ran out, or someone stopped it. */
export type EpisodeOutcome = "reached" | "time" | "stopped";

/** The opening message for a liveeval episode: the objective, and how to say it is done. */
export const objectiveOpening = (objective: string): string => `${objective}. When you have done it, say so with say and set claim.`;

export type EpisodeOptions = {
	/** The task of a liveeval episode, which ends when the agent claims it is done. Null for an open session, which a claim does not end. */
	objective: string | null;
	/** The opening message, or "" for none. A liveeval episode's is `objectiveOpening(objective)`. */
	opening: string;
	seconds: number;
	/** The file messages are appended to, one per line. Default: `inbox.txt` in the run directory. */
	inbox: string | null;
	/** The step log liveeval reads. Default: `steps.jsonl` in the run directory. */
	log: string | null;
	movement: MovementBackend;
	/** Where every Claude call goes. Resolved at startup, so a missing variable is a plain error before the episode starts. */
	endpoint: ClaudeEndpoint;
	/** Ask the mod for its height grid and put it beside the pictures in both models' requests. Off by default; the manifest records it. */
	heightGrid: boolean;
	/** The same for the crosshair target (`--crosshair`): the block, fluid or entity under it, by name, with its distance up to 12 blocks. */
	crosshair: boolean;
	/** The same for the entities in view (`--entities`): kind, where on the screen and distance up to 12 blocks. */
	entities: boolean;
	bridgeUrl: string;
	tokenFile: string;
	argv: readonly string[];
};

const PROFILE = { name: text("lamo", 60), about: text("A curious character who likes exploring and building.", 120) };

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

	set(path: "movement" | "gui", sha: string, cost: CallCost): void {
		this.byFrame.set(`${path}:${sha}`, cost);

		for (const oldest of this.byFrame.keys()) {
			if (this.byFrame.size <= 256) break;
			this.byFrame.delete(oldest);
		}
	}

	get(path: "movement" | "gui", sha: string): CallCost | null {
		return this.byFrame.get(`${path}:${sha}`) ?? null;
	}
}

/**
 * One live run. A liveeval episode has an objective, sent as the opening message, and ends at the time limit, when the agent claims it is
 * done, or on SIGINT or SIGTERM. An open session has no objective and ends only at the time limit or on a signal. In both, every line
 * appended to the inbox file is a message from a player. Every key is released at the end. The run directory gets the manifest, every model
 * call, the session events, the frames the decisions used and the agent's own sqlite store.
 */
export async function runEpisode(options: EpisodeOptions): Promise<EpisodeOutcome> {
	const { endpoint } = options;
	const context = runContext();
	const label = Value.Check(LabelledContext, context) ? context.label : options.objective === null ? "session" : "async";
	const dir = runDirectory(REPO_ROOT, label);
	const stepsFile = options.log ?? join(dir, "steps.jsonl");
	const movementName = options.movement === "decider" ? "decider" : "haiku-mock";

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
		model: { id: SONNET_MEDIUM.id, request_fields: { ...thinkingFields(SONNET_MEDIUM.thinking) } },
		controllers: { movement: movementName, gui: `${SONNET_LOW.id} ${SONNET_LOW.thinking.kind === "adaptive" ? SONNET_LOW.thinking.effort : "off"}` },
		height_grid: options.heightGrid,
		crosshair: options.crosshair,
		entities: options.entities,
		context,
	});

	const models = createModels();
	models.setProvider(claudeProvider(endpoint));
	models.setProvider(options.movement === "decider" ? deciderProvider() : haikuMockProvider({ endpoint }));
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

	const inner = classifierPolicy({ models, model: options.movement === "decider" ? deciderModel() : haikuMockModel(endpoint.baseUrl), readFrame, timeoutMs: 5000 });

	const movement: ControlPolicy = {
		async propose(packet, signal) {
			const started = performance.now();
			const result = await inner.propose(packet, signal);
			const latencyMs = Math.round(performance.now() - started);
			const usage = result.isOk() ? result.value.usage : null;
			costs.set("movement", packet.image.sha256, { latencyMs, usage: stepUsage(usage) });
			saveFrame(packet.image);
			recorder.call({ service: `movement-${movementName}`, frame: packet.image.sha256, instruction: packet.instruction, screen: packet.screen, height_grid: packet.heightGrid, crosshair: packet.crosshair, entities: packet.entities, frame_age_ms: packet.ageMs, latency_ms: latencyMs, result: result.isOk() ? result.value : null, error: result.isErr() ? { why: result.error.why, message: result.error.message } : null });

			return result;
		},
	};

	const innerGui = sonnetGui({ readFrame, endpoint });

	const gui: GuiPolicy = {
		async propose(packet, signal) {
			const started = performance.now();
			const result = await innerGui.propose(packet, signal);
			const latencyMs = Math.round(performance.now() - started);
			costs.set("gui", packet.image.sha256, { latencyMs, usage: stepUsage(result.isOk() ? result.value.usage : null) });
			saveFrame(packet.image);
			recorder.call({ service: "gui-sonnet-low", frame: packet.image.sha256, instruction: packet.instruction, screen_text: packet.screenText, frame_age_ms: packet.ageMs, latency_ms: latencyMs, result: result.isOk() ? result.value : null, error: result.isErr() ? { why: result.error.why, message: result.error.message } : null });

			return result;
		},
	};

	const wallOffset = Date.now() - systemClock.now();
	const steps = new StepLog(stepsFile, (at: Instant) => wallOffset + at, (path, sha) => costs.get(path, sha));
	let claimed = false;
	let wake: () => void = () => undefined;

	const ended = new Promise<void>((resolve) => {
		wake = resolve;
	});

	const onReply = (message: AssistantMessage): void => {
		const latencyMs = message.durationMs ?? 0;
		steps.reply({ latencyMs, usage: { input_tokens: message.usage.input + message.usage.cacheWrite, output_tokens: message.usage.output, cache_read_input_tokens: message.usage.cacheRead } });
		const tools = message.content.flatMap((block) => (block.type === "toolCall" ? [{ name: block.name, arguments: block.arguments }] : []));
		const said = message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
		const thinking = message.content.flatMap((block) => (block.type === "thinking" ? [block.thinking] : []));
		recorder.call({ service: "main-sonnet", model: message.model, latency_ms: latencyMs, stop_reason: message.stopReason, error: message.errorMessage ?? null, usage: message.usage, thinking_level: message.providerThinkingLevel ?? null, tool_calls: tools, text: said, thinking });
	};

	const port = new BridgePort({ baseUrl: options.bridgeUrl, token: readFileSync(options.tokenFile, "utf8").trim(), clock: systemClock, heightGrid: options.heightGrid, crosshair: options.crosshair, entities: options.entities });

	await port.warmReads();

	const runtime = await AgentRuntime.open({
		port,
		clock: systemClock,
		storage: await openNodeSqliteStorage(join(dir, "session.sqlite")),
		models,
		model: { provider: CLAUDE_PROVIDER, modelId: SONNET_MEDIUM.id },
		movement,
		gui,
		analyzer: pixelAnalyzer(),
		store,
		session: sessionId("live"),
		profile: PROFILE,
		standing: readStanding(),
		opening: options.opening,
		processBoot: bootId(`live-${Date.now().toString(36)}`),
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

	const inbox = new OwnerInbox(options.inbox ?? join(dir, "inbox.txt"));
	const started = await runtime.start();

	if (started.isErr()) {
		recorder.end("failed", { error: started.error.message });
		await runtime.controller.close();
		throw new Error(`the bridge did not start: ${started.error.message}`);
	}

	console.error(`run: ${dir}\nscreen state from the mod: ${runtime.state.screen.hud === null ? "not reported" : "reported"}\nheight grid: ${options.heightGrid ? "on" : "off"}\ncrosshair: ${options.crosshair ? "on" : "off"}\nentities: ${options.entities ? "on" : "off"}\ninbox: ${inbox.file} (append one line per message)`);
	let messages = 0;

	const readInbox = setInterval(() => {
		for (const line of inbox.poll()) {
			messages += 1;
			const id = messageId(`chat-${messages}`);
			recorder.event("chat", { id, text: line });
			runtime.dispatch({ kind: "message", message: { id, text: text(line, 500) } }).catch((error) => recorder.event("error", { error: String(error) }));
		}
	}, 500);

	const timer = setTimeout(wake, options.seconds * 1000);
	await ended;
	clearTimeout(timer);
	clearInterval(readInbox);
	const outcome: EpisodeOutcome = stopped ? "stopped" : claimed ? "reached" : "time";
	await runtime.shutdown();
	await runtime.controller.root.abort(background, { background: true }).catch(() => undefined);
	await runtime.controller.close().catch(() => undefined);
	recorder.end("finished", { outcome, steps: steps.count });

	return outcome;
}
