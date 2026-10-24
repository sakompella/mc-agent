import { createModels, fauxProvider, type FauxProviderHandle } from "@earendil-works/pi-ai";
import { MemoryStorage, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { VirtualClock } from "../../../sandbox/src/bridge/clock.ts";
import { type CompactionConfig, DEFAULT_COMPACTION } from "../compaction.ts";
import type { ActionMode, DecisionPath, Rejection } from "../../../sandbox/src/bridge/domain.ts";
import { DRIVE_CHOICES, type InstinctResult } from "../policy/policy.ts";
import { FrameStore, type FrameStoreLimits } from "../frames.ts";
import { bootId, sessionId, text } from "../../../sandbox/src/bridge/ids.ts";
import type { FrameAnalyzer } from "../observation.ts";
import { ScriptedGui, ScriptedMovement, ScriptedReview, type GuiScript, type MovementScript, type ReviewScript } from "../policy/scripted.ts";
import type { ReduceConfig } from "../reduce.ts";
import { DEFAULT_REDUCE } from "../reduce.ts";
import { context } from "../controller.ts";
import { AgentRuntime } from "../runtime.ts";
import { readStanding } from "../standing.ts";
import { GameSim, type SimOptions } from "../../../sandbox/test/sim/game-sim.ts";
import { type AgentScript, hourGuiScript, hourMovementScript, scriptedAgent } from "./hour-script.ts";
import { decodeFrame } from "../../../sandbox/test/sim/render.ts";
import { World, type WorldEvent, type WorldOptions } from "../../../sandbox/test/sim/world.ts";

/** The analyzer of the simulator: it reads the stand-in pixels back out of the frame bytes, and nothing else. */
export const simAnalyzer: FrameAnalyzer = {
	features: (png) => {
		const r = decodeFrame(png);

		return r === null ? null : { scene: r.scene, signature: `${r.view}:${r.crack}:${r.wood}:${r.screen}`, tracking: r.target !== "none" };
	},
};

export type HarnessOptions = {
	/** A pi-durable storage. */
	storage?: Storage;
	/** A sqlite file. With neither this nor `storage` the run is in memory. */
	file?: string;
	world?: readonly WorldEvent[];
	worldOptions?: WorldOptions;
	agentLatencyMs?: (call: number) => number;
	movementLatencyMs?: (call: number) => number;
	instinctLatencyMs?: (call: number) => number;
	reviewLatencyMs?: (call: number) => number;
	guiLatencyMs?: (call: number) => number;
	/** The stand-in controllers keep answering an aborted call as if it were not, like a service that cannot cancel. */
	ignoreAbort?: boolean;
	/** The run's starting action mode. Default: careful. */
	actionMode?: ActionMode;
	movementScript?: MovementScript;
	/** Instinct's answers. Default: the hour's movement script read as drives. */
	instinctScript?: MovementScript<InstinctResult>;
	/** Movement's review of cruise. Default: keep. */
	reviewScript?: ReviewScript;
	guiScript?: GuiScript;
	/** The agent presses the inventory every this many finished jobs. */
	inventoryEvery?: number;
	/** Messages with this text in them are read but never answered. */
	ignoreMessagesWith?: string;
	/** The run's opening message. Default: none. */
	opening?: string;
	/** Use the opt-in general search guidance in the mind standing text. */
	searchGuidance?: boolean;
	/** Give the mind the `look_around` tool. Default: off. */
	lookAround?: boolean;
	/** A successful `reconsider` ends the mind's turn. Default: off. */
	reconsiderEndsTurn?: boolean;
	sim?: Partial<SimOptions>;
	compaction?: Partial<CompactionConfig>;
	reduce?: Partial<ReduceConfig>;
	frameLimits?: FrameStoreLimits;
	mindObserveMs?: number | null;
	canaries?: readonly string[];
	/** Reads the frames. Default: `simAnalyzer`, which reads the stand-in pixels; a run that serves a real picture needs the live one. */
	analyzer?: FrameAnalyzer;
};

export const SESSION_ID = sessionId("session-1");

export const SIM_PROFILE = { name: text("lamo", 60), about: text("A curious character who likes exploring and building.", 120) };

const MODEL = { provider: "faux-agent", modelId: "faux-sonnet" } as const;

/** Everything of a simulated run, on one virtual clock: the world, the bridge, the agent and its models. */
export class Harness {
	readonly said: string[] = [];
	readonly claims: string[] = [];
	readonly errors: string[] = [];
	readonly refusals: { path: DecisionPath; reason: Rejection }[] = [];
	runtime!: AgentRuntime;
	instinct!: ScriptedMovement<InstinctResult>;
	movement!: ScriptedMovement;
	review!: ScriptedReview;
	gui!: ScriptedGui;
	readonly faux: FauxProviderHandle;
	readonly agent: AgentScript;
	private launches = 0;
	private storage!: Storage;
	private simLoop: Promise<void> | null = null;

	private constructor(
		readonly clock: VirtualClock,
		readonly world: World,
		readonly sim: GameSim,
		readonly store: FrameStore,
		private readonly options: HarnessOptions,
	) {
		this.faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId, reasoning: false, input: ["text", "image"], contextWindow: options.compaction?.contextWindow ?? DEFAULT_COMPACTION.contextWindow }] });
		this.agent = scriptedAgent({ clock, latencyMs: options.agentLatencyMs, inventoryEvery: options.inventoryEvery, ignoreMessagesWith: options.ignoreMessagesWith });
		this.agent.install(this.faux);
	}

	static async create(options: HarnessOptions = {}): Promise<Harness> {
		const clock = new VirtualClock(0);
		const world = new World(options.world ?? [], options.worldOptions);
		const sim = new GameSim({ clock, world, ...options.sim });
		const harness = new Harness(clock, world, sim, new FrameStore(options.frameLimits), options);
		await harness.open();

		return harness;
	}

	private async open(): Promise<void> {
		const { options, clock } = this;
		this.storage = options.storage ?? (options.file === undefined ? new MemoryStorage() : await openNodeSqliteStorage(options.file));
		const models = createModels();
		models.setProvider(this.faux.provider);
		const readFrame = (image: Parameters<FrameStore["read"]>[0]) => this.store.read(image).unwrapOr(new Uint8Array());
		const { ignoreAbort } = options;
		this.movement = new ScriptedMovement(options.movementScript ?? hourMovementScript(readFrame), { clock, latencyMs: options.movementLatencyMs ?? (() => 350), ignoreAbort });
		this.instinct = new ScriptedMovement(options.instinctScript ?? hourMovementScript(readFrame, DRIVE_CHOICES), { clock, latencyMs: options.instinctLatencyMs ?? (() => 350), ignoreAbort });
		this.review = new ScriptedReview(options.reviewScript ?? (() => ({ kind: "keep", usage: null })), { clock, latencyMs: options.reviewLatencyMs ?? (() => 350), ignoreAbort });
		this.gui = new ScriptedGui(options.guiScript ?? hourGuiScript, { clock, latencyMs: options.guiLatencyMs ?? (() => 900), ignoreAbort });
		this.launches += 1;
		this.runtime = await AgentRuntime.open({
			port: this.sim,
			clock,
			storage: this.storage,
			models,
			model: MODEL,
			actionMode: options.actionMode ?? "careful",
			instinct: this.instinct,
			movement: this.movement,
			review: this.review,
			gui: this.gui,
			analyzer: options.analyzer ?? simAnalyzer,
			store: this.store,
			session: SESSION_ID,
			profile: SIM_PROFILE,
			standing: readStanding(options.searchGuidance),
			opening: options.opening ?? "",
			processBoot: bootId(`proc-${this.launches}`),
			mindObserveMs: this.options.mindObserveMs,
			lookAround: options.lookAround,
			reconsiderEndsTurn: options.reconsiderEndsTurn,
			reduce: { ...DEFAULT_REDUCE, ...options.reduce },
			compaction: { ...DEFAULT_COMPACTION, ...options.compaction },
			canaries: options.canaries,
			onSay: (said) => this.said.push(said),
			onClaim: (claim) => this.claims.push(claim),
			onRefusal: ({ path, reason }) => this.refusals.push({ path, reason }),
			onError: (what) => this.errors.push(what),
		});
	}

	/** Awaits work that depends on the virtual clock, moving time along until it is done. */
	drive<T>(work: Promise<T>, maxMs = 60_000): Promise<T> {
		return this.clock.until(work, maxMs);
	}

	/** Starts the bridge, if it is not running, and the agent. */
	async start(): Promise<void> {
		if (this.simLoop === null) this.simLoop = this.sim.start();
		const started = await this.drive(this.runtime.start());

		if (started.isErr()) throw new Error(started.error.message);
	}

	run(ms: number, stepMs = 1000): Promise<void> {
		return this.clock.run(ms, stepMs);
	}

	/** A player writes in the game chat, and the agent reads it. */
	async player(textValue: string, sender = "alex"): Promise<void> {
		this.sim.chat.arrive(sender, textValue);
		await this.drive(this.runtime.pollChat());
	}

	/** The agent process dies: nothing is released, nothing is written, the bridge and the world go on. */
	async crash(): Promise<void> {
		this.runtime.abandon();
		await this.closeController();
	}

	/** Closing waits for the conversation's tasks. A model call that sleeps on the virtual clock would never end, so they are aborted and time moves on. */
	private async closeController(): Promise<void> {
		const { controller } = this.runtime;
		await this.drive(controller.root.abort(context, { background: true })).catch(() => undefined);
		await this.drive(controller.close()).catch(() => undefined);
	}

	/** A new agent process on the same storage and the same bridge. Its start reconciles whatever the old one left live. */
	async restart(): Promise<void> {
		await this.open();
		const started = await this.drive(this.runtime.start());

		if (started.isErr()) throw new Error(started.error.message);
	}

	async finish(): Promise<void> {
		await this.drive(this.runtime.shutdown());
		this.sim.stop();
		await this.clock.advance(100);
		await this.closeController();
	}
}
