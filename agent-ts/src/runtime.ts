import type { AssistantMessage, Message, Models } from "@earendil-works/pi-ai";
import { CompactionTask, ConversationBusy, createRegistry, defineExtension, type Storage, GenerationTask, hook, type ModelRef, type UserInput } from "@earendil-works/pi-durable";
import { Result } from "better-result";
import type { ErrorSink } from "../../sandbox/src/bridge/errors.ts";
import { pictureShowsInputs } from "./admit.ts";
import { agentTools, type ToolHost, ToolRefusal } from "./agent-tools.ts";
import type { Clock } from "../../sandbox/src/bridge/clock.ts";
import { type ChatArrival, chatEventFor, chatIntake, chatNotice, chatRequestId } from "../../sandbox/src/bridge/chat.ts";
import { buildSummary, type CompactionConfig, DEFAULT_COMPACTION, piPolicy, shouldCompactEarly } from "./compaction.ts";
import { context, SessionController } from "./controller.ts";
import { Controllers, type ControllersConfig } from "./controllers.ts";
import { describeIntent, describeLayers, describeLookAround, describeLookAroundView, describeStatus, LOOK_AROUND_LABELS } from "./describe.ts";
import { type ActionMode, type ActionOutcome, type ActionProposal, type AcceptedAction, type AgentProfile, type AgentSession, type Effect, type EventBody, type SessionEvent, type MotorIntent, type Notice, type ObservationMeta, type OperatorCommand, type OutgoingChat, type Rect01, type RefusedDecision, type Transition, degrees, liveActions, nothingDelegated } from "../../sandbox/src/bridge/domain.ts";
import type { FrameStore } from "./frames.ts";
import { InputController, type InputConfig } from "../../sandbox/src/bridge/input-controller.ts";
import type { ActionId, BootId, SessionId } from "../../sandbox/src/bridge/ids.ts";
import { duration, instant, parseBlock, parseDuration, parseText, text, TEXT, visualAnchorId } from "../../sandbox/src/bridge/ids.ts";
import { journalLines, searchJournal } from "./journal.ts";
import { DEFAULT_HUB, FrameHub, type FrameAnalyzer, type HubConfig, type HubEvent, type HubFrame } from "./observation.ts";
import type { GamePortV2, InputStatus } from "../../sandbox/src/bridge/port.ts";
import { pictureNotes } from "./picture-notes.ts";
import type { ControlPolicy, GuiPolicy, InstinctPolicy, ReviewPolicy } from "./policy/policy.ts";
import { type ReduceConfig, DEFAULT_REDUCE } from "./reduce.ts";
import type { ScreenState } from "../../sandbox/src/bridge/screen.ts";
import { register, limitImages } from "./tools.ts";

export type RuntimeDeps = {
	port: GamePortV2;
	clock: Clock;
	storage: Storage;
	/** pi-ai model access: the real provider, or a faux one in tests. */
	models: Models;
	/** The main model of the conversation. */
	model: ModelRef;
	/** The run's starting action mode. Only the first boot takes it; a restart keeps the journaled one. */
	actionMode: ActionMode;
	/** Instinct, which updates the drive in cruise. */
	instinct: InstinctPolicy;
	/** Movement, which chooses each bounded action in careful. */
	movement: ControlPolicy;
	/** Movement looking in on cruise, where it may ask for careful. */
	review: ReviewPolicy;
	gui: GuiPolicy;
	analyzer: FrameAnalyzer;
	store: FrameStore;
	session: SessionId;
	profile: AgentProfile;
	/** The standing file's text. It becomes the system prompt of the main conversation when the conversation is created. */
	standing: string;
	/** The run's opening message, or "" for none. It begins the first user message, once: a restart from the journal does not send it again. */
	opening: string;
	/** Names this process. A new one starts at every launch, so ids from two launches never collide. */
	processBoot: BootId;
	/** Optional cadence for visual notices while a movement instruction is delegated. Null disables them. */
	mindObserveMs?: number | null;
	/** A test switch: the mind gets the `look_around` tool. */
	lookAround?: boolean;
	/** A test switch: a successful `reconsider` ends the mind's turn. */
	reconsiderEndsTurn?: boolean;
	reduce?: ReduceConfig;
	compaction?: CompactionConfig;
	hub?: HubConfig;
	input?: InputConfig;
	controllers?: ControllersConfig;
	/** Values that must never reach a model. A notice that holds one is dropped and reported. The tests plant evaluator values here. */
	canaries?: readonly string[];
	onSay?: (text: string) => void;
	onClaim?: (claim: string) => void;
	/** A reply or a direct action the session did not admit, and why. */
	onRefusal?: (refusal: RefusedDecision) => void;
	onError?: ErrorSink;
	/** Every durable session event, for the run log. */
	onEvent?: (event: SessionEvent, state: AgentSession) => void;
	/** Every reply of the main model, with its usage and how long it took. */
	onReply?: (message: AssistantMessage) => void;
};

/**
 * What an action that was live when the last process died came to, from what the bridge says. A command the bridge never saw, on the same
 * bridge boot, never ran. One it applied ran its course. After a bridge restart nothing can be said, and the outcome stays unknown.
 */
export function reconcileOutcome(action: AcceptedAction, previousBoot: BootId, status: Pick<InputStatus, "boot" | "commands">): ActionOutcome | null {
	if (status.boot !== previousBoot) return null;
	const mine = status.commands.filter((c) => c.commandId.startsWith(`${action.id}.`));

	if (mine.length === 0) return { kind: "rejected", reason: "never-applied" };

	if (mine.some((c) => c.state === "applied" || (c.state === "expired" && c.appliedAt !== undefined))) return { kind: "expired" };

	if (mine.some((c) => c.state === "revoked")) return { kind: "cancelled", reason: "restart" };

	if (mine.every((c) => c.state === "expired" || c.state === "rejected")) return { kind: "rejected", reason: "never-applied" };

	return null;
}

/** How often the mod's chat is read. */
const CHAT_POLL_MS = 250;

/** How long nothing may reach the mind, with nothing delegated, before it is given a turn. */
export const IDLE_WAKE_MS = 30_000;

/** How long a direct action's completion waits for a picture taken after its input, before it goes as text only. */
export const COMPLETION_PICTURE_WAIT_MS = 1500;

const lookAroundTurn = (): ActionProposal => ({ intent: { kind: "look", yaw: degrees(90), pitch: degrees(0), overMs: 0 }, stopWhen: [], reason: text("look around", TEXT.reason), quietCompletion: true });

/** One view of a look-around: the turn (from 0) that it follows, and the picture proven to show it, or null when none came in time. */
type LookAroundView = { turn: number; frame: HubFrame | null };

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

/** The action whose completion a notice's picture must show, or null when the notice asks for the newest picture or none. */
const completedAction = (frame: Notice["frame"]): ActionId | null => (frame === true || frame === false ? null : frame.afterAction);

const tokensOf = (message: Message): number => {
	if (message.role === "assistant") return Math.ceil(JSON.stringify(message.content).length / 4);

	return Math.ceil((Array.isArray(message.content) ? JSON.stringify(message.content.map((b) => (b.type === "image" ? "image" : b))) : message.content).length / 4);
};

/** The imperative shell: it owns the loops, the network and the clock, and hands every decision to the reducer. */
export class AgentRuntime implements ToolHost {
	readonly hub: FrameHub;
	readonly input: InputController;
	readonly controllers: Controllers;
	/** The size of the last request's context, as the model's own usage report gave it. */
	contextTokens = 0;
	/** The size of every request, from the model's own usage report. */
	readonly requestLog: { turn: number; inputTokens: number; outputTokens: number; pictures: number }[] = [];
	/** Every notice sent to the conversation, for the tests and the run log. */
	readonly notices: { cursor: number; notice: Notice }[] = [];
	private running = false;
	private lastCompactedAt: number | null = null;
	private compacting = false;
	private readonly work = new Set<Promise<unknown>>();
	private loops: Promise<unknown>[] = [];
	private submitted = 0;
	private lastPictures = 0;
	private lastScreenRefreshAt = Number.NEGATIVE_INFINITY;
	private chatPoll: Promise<void> = Promise.resolve();
	private chatDown = false;
	/** When the mind last had something: a notice put into its conversation, the end of its turn, or any moment something was delegated. A try at waking it also counts, so the next is a full wait later. */
	private mindActiveAt: number;
	/** How long the mind chose to wait before its next idle wake, until something reaches it. Null means the usual `IDLE_WAKE_MS`. */
	private wakeAfterMs: number | null = null;
	/** Last scheduled attempt for an optional delegated-instruction observation; independent of idle wakes. */
	private lastMindObserveAttemptAt: number;
	/** Identity of the newest image successfully submitted to the mind. */
	private lastMindImage: { boot: BootId; seq: number; capturedAtUtc: string } | null = null;
	private mindObservationPending = false;
	private lookingAround = false;

	private constructor(
		private readonly deps: RuntimeDeps,
		readonly controller: SessionController,
	) {
		const { port, clock } = deps;
		this.mindActiveAt = clock.now();
		this.lastMindObserveAttemptAt = clock.now();
		this.hub = new FrameHub(port, deps.analyzer, deps.store, clock, deps.processBoot, deps.hub);
		this.input = new InputController({ port, clock, session: deps.session, emit: async (body) => void (await this.dispatch(body)), frameRefOf: (id) => this.hub.frameRefOf(id), lastChangeAt: () => this.hub.lastChangeAt, onError: deps.onError, config: deps.input });
		this.controllers = new Controllers({ controller, hub: this.hub, store: deps.store, clock, instinct: deps.instinct, movement: deps.movement, review: deps.review, gui: deps.gui, apply: (t) => this.apply(t), config: deps.controllers, onError: deps.onError });
	}

	/** Opens the storage, builds the conversation with its tools and hooks, and returns the runtime. Nothing runs until `start`. */
	static async open(deps: RuntimeDeps): Promise<AgentRuntime> {
		const compaction = deps.compaction ?? DEFAULT_COMPACTION;
		let self: AgentRuntime | null = null;

		const live = (): AgentRuntime => {
			if (self === null) throw new Error("the runtime is not open yet");

			return self;
		};

		const registry = createRegistry();
		registry.install(
			defineExtension({
				name: "lamo",
				tools: agentTools({
					setInstruction: (...a) => live().setInstruction(...a),
					stopMovement: () => live().stopMovement(),
					switchMode: (...a) => live().switchMode(...a),
					direct: (...a) => live().direct(...a),
					handOffToGui: (...a) => live().handOffToGui(...a),
					notes: (...a) => live().notes(...a),
					recall: (...a) => live().recall(...a),
					say: (...a) => live().say(...a),
					reconsider: (...a) => live().reconsider(...a),
				}, { lookAround: deps.lookAround === true ? () => live().lookAround() : undefined, reconsiderEndsTurn: deps.reconsiderEndsTurn === true }).map(register),
				hooks: [
					hook(GenerationTask, {
						beforeRequest: (request) => {
							const messages = limitImages(request.messages, compaction.keepImages);
							live().lastPictures = messages.filter((m) => m.role === "user" && Array.isArray(m.content) && m.content.some((b) => b.type === "image")).length;

							return { messages };
						},
						afterResponse: (message) => live().onTurn(message),
					}),
					hook(CompactionTask, {
						beforeCompact: (request) => live().onCompaction(request.messages),
					}),
				],
			}),
		);

		const controller = await SessionController.open({
			storage: deps.storage,
			clock: deps.clock,
			models: deps.models,
			registry,
			settings: {
				get compaction() {
					return piPolicy(compaction);
				},
			},
			fresh: { id: deps.session, profile: deps.profile },
			agent: { model: deps.model, thinkingLevel: "medium", instructions: deps.standing },
			config: deps.reduce ?? DEFAULT_REDUCE,
			onReport: (error) => deps.onError?.(String(error)),
			onEvent: deps.onEvent,
		});

		self = new AgentRuntime(deps, controller);

		return self;
	}

	get state(): AgentSession {
		return this.controller.state;
	}

	private get compactionConfig(): CompactionConfig {
		return this.deps.compaction ?? DEFAULT_COMPACTION;
	}

	private track<T>(promise: Promise<T>): void {
		const tracked = promise.catch((error) => this.deps.onError?.(String(error))).finally(() => this.work.delete(tracked));
		this.work.add(tracked);
	}

	async dispatch(body: EventBody): Promise<Transition> {
		const transition = await this.controller.dispatch(body);
		await this.apply(transition);

		return transition;
	}

	/** Runs what a transition asks for. A revoke is awaited, so no later effect of the same transition starts under the old fence. */
	async apply(transition: Transition | null, options: { quiet?: boolean } = {}): Promise<void> {
		if (transition === null) return;
		const cursor = transition.state.cursor;
		let index = 0;

		for (const effect of transition.effects) {
			switch (effect.kind) {
				case "revoke":
					await this.input.stop(effect.fence, effect.reason);
					break;
				case "start-action":
					this.track(this.input.replace(effect.action, effect.ends));
					break;
				case "notify": {
					if (options.quiet === true) break;
					const sent = this.notify(effect.notice, `n${cursor}-${index++}`, cursor);

					// A completion waits for its picture without holding up the events behind it.
					if (completedAction(effect.notice.frame) === null) await sent;
					else this.track(sent);
					break;
				}

				case "say":
					await this.postSay(effect, true);
					break;
				case "deliver-chat":
					await this.deliverChat(effect.arrival);
					break;
				case "claim":
					this.deps.onClaim?.(effect.text);
					break;
				case "refused":
					this.deps.onRefusal?.(effect);
					break;
				case "abort-decisions":
					if (effect.why === "mode") this.controllers.abortWorld();
					else this.controllers.abortAll();
					break;
				case "stop-renewing":
					await this.input.stopRenewing(effect.action, effect.reason);
					break;
			}
		}
	}

	/** Puts a chat message into the conversation under its own request id, then records that it went in. A repeat after a crash is the same input. */
	private async deliverChat(arrival: ChatArrival): Promise<void> {
		await this.notify({ urgent: true, text: chatNotice(arrival), frame: true }, chatRequestId(arrival));
		await this.dispatch({ kind: "chat-delivered", boot: arrival.boot, seq: arrival.seq });
	}

	/**
	 * Sends one said message to the game under its stable id. The mod sends an id once per boot, so a repeat after a crash says nothing twice.
	 * The model is told of a failure unless a `say` call is waiting for the answer and reports it itself.
	 */
	private async postSay(message: OutgoingChat, notify: boolean): Promise<Result<void, string>> {
		const sent = await this.deps.port.sendChat(message.id, message.text);

		if (sent.isErr()) {
			const why = text(sent.error.message, TEXT.note);
			await this.dispatch({ kind: "say-failed", send: message.id, why, notify });

			return Result.err(why);
		}

		this.deps.onSay?.(message.text);
		await this.dispatch({ kind: "said", send: message.id });

		return Result.ok(undefined);
	}

	/** Sends the messages the last process left unsent, one at a time and in order. */
	private async resendOutbox(): Promise<void> {
		for (const message of this.state.chat.outbox) await this.postSay(message, true);
	}

	/**
	 * Reads the mod's chat after the cursor and journals what is new, one event per arrival, and a gap event where messages were lost.
	 * Polls never overlap. A failed read changes nothing and the next poll reads from the same cursor.
	 */
	pollChat(): Promise<void> {
		const run = this.chatPoll.then(() => this.readChatOnce());
		this.chatPoll = run.catch(() => undefined);

		return run;
	}

	private async readChatOnce(): Promise<void> {
		const { port } = this.deps;
		const { cursor } = this.state.chat;
		let read = await port.readChat(cursor?.seq ?? 0);

		if (read.isOk() && cursor !== null && read.value.boot !== cursor.boot) read = await port.readChat(0);

		if (read.isErr()) {
			if (!this.chatDown) this.deps.onError?.(`chat could not be read: ${read.error.message}`);
			this.chatDown = true;

			return;
		}

		this.chatDown = false;
		const intake = chatIntake(cursor, read.value);

		if (intake.sync !== null) await this.dispatch(intake.sync);

		for (const arrival of intake.arrivals) {
			await this.apply(await this.controller.dispatchFrom((state) => chatEventFor(state.chat.cursor, arrival)));
			this.hub.chatArrived(arrival);
		}
	}

	private async chatLoop(): Promise<void> {
		while (this.running) {
			await this.pollChat().catch((error) => this.deps.onError?.(String(error)));
			await this.deps.clock.sleep(CHAT_POLL_MS);
		}
	}

	/**
	 * A picture that shows the input of a direct action, or null when the input has no receipt or no such picture comes within
	 * `COMPLETION_PICTURE_WAIT_MS`. The action's own terminal accounting never waits for it.
	 */
	private async pictureAfter(action: ActionId): Promise<HubFrame | null> {
		const { clock } = this.deps;
		const giveUpAt = clock.now() + COMPLETION_PICTURE_WAIT_MS;

		while (this.running && this.state.control.applied.some((input) => input.action === action)) {
			const latest = this.hub.latest();

			if (latest !== null && pictureShowsInputs(this.state, latest.observation)) return latest;

			if (clock.now() >= giveUpAt) return null;
			await clock.sleep((this.deps.hub ?? DEFAULT_HUB).pollMs);
		}

		return null;
	}

	/** A frame's picture as conversation blocks, then its notes, or null when the frame's bytes are gone. */
	private pictureBlocks(frame: HubFrame): Exclude<UserInput, string> | null {
		const bytes = this.deps.store.read(frame.observation.image);

		if (bytes.isErr()) return null;

		return [{ type: "image", data: base64(bytes.value), mimeType: "image/png" }, ...pictureNotes(frame).map((note) => ({ type: "text" as const, text: note }))];
	}

	/**
	 * Puts an event into the conversation as a user message, with the newest picture when it asks for one, and that frame's height grid,
	 * crosshair target and entities in view right after it, for those the run has on. A completion carries a picture that shows
	 * its input, waiting a moment for it, or goes as text only. Reads go only with their picture. Urgent ones
	 * interrupt a turn. A look-around's `views` follow, each with a line of its own before its picture.
	 */
	private async notify(notice: Notice, requestId: string, cursor: number = this.state.cursor, views: readonly LookAroundView[] = []): Promise<boolean> {
		const leaked = (this.deps.canaries ?? []).filter((value) => notice.text.includes(value));

		if (leaked.length > 0) {
			this.deps.onError?.(`a notice held an evaluator value and was not sent: ${leaked.join(", ")}`);

			return false;
		}

		const requirement = notice.frame;
		const latest = requirement === false ? null : this.hub.latest();

		const state = this.state;

		if (notice.observation !== undefined && (state.control.owner !== "movement" || state.screen.kind !== "game" || state.control.instruction?.revision !== notice.observation.instructionRevision || latest?.observation.id !== notice.observation.id || !this.newerMindFrame(latest.observation))) return false;
		const completed = completedAction(requirement);
		let frame = latest;

		if (notice.observation !== undefined) frame = latest !== null && pictureShowsInputs(state, latest.observation) ? latest : null;
		else if (completed !== null) frame = await this.pictureAfter(completed);

		if (notice.observation !== undefined && frame === null) return false;
		const content: UserInput = [{ type: "text", text: notice.text }];
		const shown = frame === null ? null : this.pictureBlocks(frame);

		if (notice.observation !== undefined && shown === null) return false;

		if (shown !== null) content.push(...shown);
		let imaged = shown === null ? null : frame;

		for (const view of views) {
			const blocks = view.frame === null ? null : this.pictureBlocks(view.frame);
			content.push({ type: "text", text: describeLookAroundView(view.turn, blocks !== null, COMPLETION_PICTURE_WAIT_MS / 1000) });

			if (blocks !== null) {
				content.push(...blocks);
				imaged = view.frame;
			}
		}

		const whenBusy = notice.onlyIfIdle === true ? "reject" : notice.urgent ? "steer" : "followUp";

		try {
			await this.controller.root.submit({ type: "input", content, whenBusy, requestId }, context);
		} catch (error) {
			if (error instanceof ConversationBusy) return false;
			throw error;
		}

		this.notices.push({ cursor, notice });

		if (imaged !== null) this.lastMindImage = { boot: imaged.observation.bridgeBoot, seq: imaged.observation.frameSeq, capturedAtUtc: imaged.observation.capturedAtUtc };
		this.submitted += 1;
		this.mindActiveAt = this.deps.clock.now();
		this.wakeAfterMs = null;

		return true;
	}

	/**
	 * Boots the session, takes the bridge, and starts the loops. A live action from the last process is reconciled with the bridge first.
	 * One frame is fetched before the boot event, so the first notice carries a picture. A first run reads the chat there too, so what
	 * arrives after that read is the run's.
	 */
	async start(): Promise<Result<void, ToolRefusal>> {
		const { port } = this.deps;
		const { controller } = this;
		const previous = controller.state.control;
		const wasLive = liveActions(previous).map((s) => s.action);
		const reconciled: { action: AcceptedAction; outcome: ActionOutcome }[] = [];

		if (wasLive.length > 0 && previous.bridgeSession !== null) {
			const { bridgeSession } = previous;
			const status = await port.status(bridgeSession.session);

			for (const action of wasLive) {
				const outcome = status.isOk() ? reconcileOutcome(action, bridgeSession.boot, status.value) : null;

				if (outcome !== null) reconciled.push({ action, outcome });
			}
		}

		const caps = await port.capabilities();

		if (caps.isErr()) return Result.err(new ToolRefusal({ message: caps.error.message }));
		const taken = await this.input.start();

		if (taken.isErr()) return Result.err(new ToolRefusal({ message: taken.error.message }));
		const bridge = this.input.inspect().session;
		await Promise.all([this.hub.pollOnce(), this.state.chat.cursor === null ? this.pollChat() : undefined]);
		this.controller.harness.resume();
		await this.dispatch({ kind: "boot", boot: this.deps.processBoot, capabilities: caps.value.capabilities, screenReported: caps.value.screenReported, screen: this.hub.latest()?.observation.screen, opening: controller.state.boot === null ? this.deps.opening : "", actionMode: this.deps.actionMode, bridge: bridge === null ? null : { session: bridge, boot: taken.value.boot } });

		for (const { action, outcome } of reconciled) await this.dispatch({ kind: "action", action: action.id, state: { kind: "terminal", id: action.id, action, outcome } });

		for (const arrival of this.state.chat.undelivered) await this.deliverChat(arrival);
		this.hub.subscribe((event) => this.onHub(event));
		this.running = true;
		this.mindActiveAt = this.deps.clock.now();
		this.loops = [this.hub.start(), this.tickLoop(), this.chatLoop()];

		this.track(this.resendOutbox());

		return Result.ok(undefined);
	}

	private onHub(event: HubEvent): void {
		this.input.onHub(event);

		if (event.kind === "stalled" || event.kind === "flowing") {
			this.track(this.dispatch({ kind: "connection", what: "frames", state: event.kind === "stalled" ? "lost" : "restored" }));

			return;
		}

		const { signals, screen, ...meta } = event.frame.observation;

		for (const signal of signals) this.track(this.dispatch({ kind: "visual", observation: meta, signal, screen }));

		if (signals.length === 0) this.refreshScreen(screen);
	}

	/** Keeps the session's screen state current between signals, so the text in notices and the GUI controller's packet is not stale. */
	private refreshScreen(screen: ScreenState): void {
		const now = this.deps.clock.now();
		const current = this.state.screen;

		if (now - this.lastScreenRefreshAt < (this.deps.hub ?? DEFAULT_HUB).screenRefreshMs) return;

		if (screen.kind !== current.kind || JSON.stringify(screen) === JSON.stringify(current)) return;
		this.lastScreenRefreshAt = now;
		this.track(this.dispatch({ kind: "screen", screen }));
	}

	private async tickLoop(): Promise<void> {
		const { clock } = this.deps;
		const every = this.deps.controllers?.tickMs ?? 100;

		while (this.running) {
			try {
				await this.controllers.tick();
				this.maybeCompact();
				this.wakeIdleMind();
				this.observeInstruction();
			} catch (error) {
				this.deps.onError?.(String(error));
			}

			await clock.sleep(every);
		}
	}

	private newerMindFrame(frame: ObservationMeta): boolean {
		const last = this.lastMindImage;

		return last === null || (frame.bridgeBoot === last.boot ? frame.frameSeq > last.seq : frame.capturedAtUtc > last.capturedAtUtc);
	}

	/** Sends a current, proven frame at the configured cadence while an instruction is delegated. Busy turns are skipped, not queued. */
	private observeInstruction(): void {
		const interval = this.deps.mindObserveMs;
		const now = this.deps.clock.now();

		if (interval === undefined || interval === null || interval <= 0 || now - this.lastMindObserveAttemptAt < interval) return;
		this.lastMindObserveAttemptAt = now;
		const { instruction, owner } = this.state.control;
		const frame = this.hub.latest();

		if (owner !== "movement" || this.state.screen.kind !== "game" || instruction === null || frame === null || !pictureShowsInputs(this.state, frame.observation)) return;

		if (this.mindObservationPending) return;

		if (!this.newerMindFrame(frame.observation)) return;
		this.mindObservationPending = true;
		this.track(this.controller.dispatchFrom((state) => state.control.instruction?.revision === instruction.revision ? { kind: "mind-observe", instructionRevision: instruction.revision, observation: frame.observation } : null).then((transition) => this.apply(transition)).finally(() => { this.mindObservationPending = false; }));
	}

	/**
 * Gives the mind a turn when nothing was delegated and nothing reached it for `IDLE_WAKE_MS`. The wait and whether the mind chose it are read now. The wake is
 * dropped if, by the time the session decides, something is delegated or something reached the mind.
 */
	private wakeIdleMind(): void {
		const now = this.deps.clock.now();

		if (!nothingDelegated(this.state)) this.mindActiveAt = now;

		const scheduled = this.wakeAfterMs !== null;
		const idleMs = this.wakeAfterMs ?? IDLE_WAKE_MS;

		if (now - this.mindActiveAt < idleMs) return;
		this.mindActiveAt = now;

		const wake = (state: AgentSession): EventBody | null => (nothingDelegated(state) && this.mindActiveAt === now ? { kind: "mind-idle", idleMs, scheduled } : null);

		this.track(this.controller.dispatchFrom(wake).then((transition) => this.apply(transition)));
	}

	/** The game-aware timing: compact early only when the agent is idle. A busy agent waits for pi-durable's own boundary rules. */
	private maybeCompact(): void {
		if (this.compacting) return;
		const now = instant(this.deps.clock.now());

		if (!shouldCompactEarly(this.state, this.contextTokens, now, this.lastCompactedAt, this.compactionConfig)) return;
		this.track(this.compactNow("early, while the agent is idle"));
	}

	/** Asks pi-durable to compact now. The summary comes from `onCompaction`. */
	async compactNow(why: string): Promise<void> {
		if (this.compacting) return;
		this.compacting = true;

		try {
			const id = await this.controller.root.compact(why, context);
			await this.controller.harness.waitForTask(id, context);
		} finally {
			this.compacting = false;
		}
	}

	// Hooks of the conversation

	onTurn(message: AssistantMessage): void {
		const { usage } = message;
		this.contextTokens = usage.input + usage.cacheRead + usage.cacheWrite + usage.output;
		this.requestLog.push({ turn: this.requestLog.length + 1, inputTokens: usage.input + usage.cacheRead + usage.cacheWrite, outputTokens: usage.output, pictures: this.lastPictures });
		this.deps.onReply?.(message);
		this.mindActiveAt = this.deps.clock.now();
		this.track(this.dispatch({ kind: "turn" }));
	}

	onCompaction(messages: readonly Message[]) {
		const now = instant(this.deps.clock.now());
		const summary = buildSummary(this.state, messages, now);
		this.lastCompactedAt = now;
		this.contextTokens = 0;
		this.track(this.dispatch({ kind: "compaction", tokensBefore: messages.reduce((n, m) => n + tokensOf(m), 0), summaryChars: summary.length }));

		return { summary };
	}

	// ToolHost

	async setInstruction(instruction: string, seconds: number, region: Rect01 | null): Promise<Result<string, ToolRefusal>> {
		const parsed = parseText("instruction", instruction, TEXT.note);

		if (parsed.isErr()) return Result.err(new ToolRefusal({ message: `The instruction ${parsed.error.message}.` }));
		const ttl = parseDuration("seconds", Math.round(seconds * 1000), { min: 3000, max: 120_000 });

		if (ttl.isErr()) return Result.err(new ToolRefusal({ message: `seconds ${ttl.error.message}.` }));
		const frame = this.hub.latest();
		const anchor = region === null || frame === null ? null : { id: visualAnchorId(`anchor-${frame.observation.frameSeq}`), observation: frame.observation.id, region };
		const transition = await this.dispatch({ kind: "instruction", instruction: { text: parsed.value, anchor, ttlMs: ttl.value, progressWindowMs: duration(8000) }, observation: frame?.observation.id ?? null });
		const { control, screen } = transition.state;
		const waiting = control.owner === "gui" ? ` A ${screen.kind} screen is open, so the GUI controller has the input; movement starts when the game screen is back.` : "";

		return Result.ok(`Running. The movement controller now follows "${parsed.value}" for up to ${seconds} s.${waiting} You will get an event when it ends, hands back, or something happens. You do not need to wait.`);
	}

	async stopMovement(): Promise<Result<string, ToolRefusal>> {
		await this.dispatch({ kind: "instruction", instruction: null, observation: null });

		return Result.ok("Stopping. Every key is released, the movement instruction is cleared, and the input is yours.");
	}

	async switchMode(mode: ActionMode): Promise<Result<string, ToolRefusal>> {
		const before = this.state.control.actionMode;
		const { state } = await this.dispatch({ kind: "switch", mode });
		const { instruction } = state.control;
		const standing = instruction === null ? "You have no instruction now; give one with move." : `Your instruction "${instruction.text}" stands.`;

		return Result.ok(before === mode ? `Already in ${mode}; nothing changed. ${standing}` : `Now in ${mode}. ${describeLayers(mode)} ${standing}`);
	}

	/** Proposes an action as the mind's own. The action and the session as it stood right after the action was admitted, or why it was not. */
	private async startDirect(proposal: ActionProposal): Promise<Result<{ action: AcceptedAction; admitted: AgentSession }, ToolRefusal>> {
		const frame = this.hub.latest();

		if (frame === null) return Result.err(new ToolRefusal({ message: "There is no picture yet, so nothing was applied. Try again in a moment." }));
		const { signals: _signals, screen: _screen, ...observation } = frame.observation;
		const transition = await this.controller.dispatch({ kind: "direct", observation, proposal });
		const started = transition.effects.find((e): e is Extract<Effect, { kind: "start-action" }> => e.kind === "start-action");

		if (started === undefined) {
			const refusal = transition.effects.find((e) => e.kind === "notify");
			await this.apply(transition, { quiet: true });

			return Result.err(new ToolRefusal({ message: refusal?.kind === "notify" ? refusal.notice.text : "The action was not applied." }));
		}

		await this.apply(transition);

		return Result.ok({ action: started.action, admitted: transition.state });
	}

	async direct(intent: MotorIntent, why: string): Promise<Result<string, ToolRefusal>> {
		const started = await this.startDirect({ intent, stopWhen: [], reason: text(why, TEXT.reason) });

		return started.map(({ action }) => `Running: ${describeIntent(intent)} (${action.id}). The bridge applies it within a tick; its result comes as an event.`);
	}

	/**
	 * Turns right 90 degrees four times, each turn through the normal direct-action path, and reports once with a picture after each. The first turn
	 * starts here, so a refusal answers the tool call; the rest run in the background.
	 */
	async lookAround(): Promise<Result<string, ToolRefusal>> {
		if (this.lookingAround) return Result.err(new ToolRefusal({ message: "A look-around is already running; its result comes as an event." }));
		const first = await this.startDirect(lookAroundTurn());

		if (first.isErr()) return Result.err(first.error);
		this.lookingAround = true;
		this.track(this.runLookAround(first.value).finally(() => { this.lookingAround = false; }));

		return Result.ok("Running: turning right 90 degrees four times. You get one event with a picture after each turn. It ends early if anything else acts.");
	}

	/** Waits until the bridge has applied the action, or it is certain not to be: it ended unapplied, another action took its place, or its authority ran out. */
	private async turnApplied(action: AcceptedAction): Promise<boolean> {
		const { clock } = this.deps;

		while (this.running && clock.now() < action.validUntil) {
			const { applied, pulse } = this.state.control;

			if (applied.some((input) => input.action === action.id)) return true;

			if (pulse === null || pulse.kind === "terminal" || pulse.action.id !== action.id) return false;
			await clock.sleep((this.deps.hub ?? DEFAULT_HUB).pollMs);
		}

		return false;
	}

	/** Runs the turns of a look-around from its first, and sends the one notice. A turn counts once the bridge applied it; the run ends early when anything else acted since the last turn started. */
	private async runLookAround(first: { action: AcceptedAction; admitted: AgentSession }): Promise<void> {
		const views: LookAroundView[] = [];
		let turn = first;

		for (let n = 0; n < LOOK_AROUND_LABELS.length; n++) {
			if (n > 0) {
				const { fence } = turn.admitted.control;
				const since = turn.admitted.counters.action;

				if (!this.running || this.state.control.fence !== fence || this.state.counters.action !== since) break;
				const next = await this.startDirect(lookAroundTurn());

				if (next.isErr()) break;
				turn = next.value;
			}

			if (!(await this.turnApplied(turn.action))) break;
			views.push({ turn: n, frame: await this.pictureAfter(turn.action.id) });
		}

		if (!this.running) return;
		await this.notify({ urgent: false, text: `${describeLookAround(views.length)}\n${describeStatus(this.state)}`, frame: false }, `look-around-${first.action.id}`, this.state.cursor, views);
	}

	async handOffToGui(instruction: string | null): Promise<Result<string, ToolRefusal>> {
		const parsed = instruction === null ? null : parseText("instruction", instruction, TEXT.note).unwrapOr(null);
		await this.dispatch({ kind: "gui-handoff", instruction: parsed, why: "agent" });

		return Result.ok(`Running. The GUI controller has the input${parsed === null ? "" : ` and was asked to: ${parsed}`}. Its outcome comes as an event. Use stop to take the input back.`);
	}

	async notes(textValue: string | null): Promise<Result<string, ToolRefusal>> {
		if (textValue === null) return Result.ok(this.state.notes.text === null ? "Your notes are empty." : `Your notes (revision ${this.state.notes.revision}):\n${this.state.notes.text}`);
		const parsed = parseBlock("notes", textValue, TEXT.notes);

		if (parsed.isErr()) return Result.err(new ToolRefusal({ message: `The notes ${parsed.error.message}. Nothing was changed.` }));
		const transition = await this.dispatch({ kind: "notes", text: parsed.value });

		return Result.ok(`Saved as revision ${transition.state.notes.revision}, ${parsed.value.length} characters. They will be shown again after every compaction and every ${this.deps.reduce?.reminderEvery ?? DEFAULT_REDUCE.reminderEvery} turns.`);
	}

	async recall(query: string, limit: number): Promise<Result<string, ToolRefusal>> {
		const lines = searchJournal(journalLines(await this.controller.journal()), query, limit);

		return Result.ok(lines.length === 0 ? "Nothing in your journal matches." : lines.join("\n"));
	}

	async say(textValue: string, claim: boolean): Promise<Result<string, ToolRefusal>> {
		const parsed = parseText("text", textValue, TEXT.chat);

		if (parsed.isErr()) return Result.err(new ToolRefusal({ message: `The text ${parsed.error.message}.` }));
		const transition = await this.controller.dispatch({ kind: "say", text: parsed.value, claim });
		const outgoing = transition.effects.find((e) => e.kind === "say");
		await this.apply({ ...transition, effects: transition.effects.filter((e) => e.kind !== "say") });

		if (outgoing === undefined) throw new Error("a say event emits a say effect");
		const sent = await this.postSay(outgoing, false);
		const recorded = claim ? " Your claim was recorded." : "";

		return Result.ok(sent.isOk() ? `Said in game chat.${recorded}` : `Not confirmed sent to game chat: ${sent.error}. It may or may not have appeared.${recorded}`);
	}

	async reconsider(seconds: number): Promise<Result<string, ToolRefusal>> {
		const wait = parseDuration("seconds", Math.round(seconds * 1000), { min: 5000, max: 300_000 });

		if (wait.isErr()) return Result.err(new ToolRefusal({ message: `seconds ${wait.error.message}.` }));
		this.wakeAfterMs = wait.value;

		return Result.ok(`Noted. If nothing happens and nothing is running, you get a turn after ${seconds} s. Anything that reaches you before then ends this.`);
	}

	/** An operator command. Pause and stop reach the bridge before any model is asked. */
	send(command: OperatorCommand): Promise<Transition> {
		return this.dispatch({ kind: "operator", command });
	}

	get submissions(): number {
		return this.submitted;
	}

	/** Waits for everything started so far to finish. Tests call it after the clock stops. */
	async settle(): Promise<void> {
		await this.controllers.drain();

		while (this.work.size > 0) await Promise.all(this.work);
	}

	/** Stops every loop and call and releases nothing, as a crash does. The bridge's own leases keep the keys from sticking. */
	abandon(): void {
		this.running = false;
		this.hub.stop();
		this.input.abandon();
		this.controllers.abortAll();
	}

	/** Stops the loops, releases every key, and writes the snapshot. */
	async shutdown(): Promise<void> {
		this.running = false;
		this.hub.stop();
		this.controllers.abortAll();
		await this.input.stop(this.state.control.fence, "operator-stop");
		await this.settle();
		await Promise.allSettled(this.loops);
		await this.controller.checkpoint();
	}
}
