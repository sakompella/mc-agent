import { Result } from "better-result";
import type { Clock } from "../../src/bridge/clock.ts";
import { type BootId, type BridgeInstant, bootId, bridgeInstant, type ChatSendId, type CommandId, type ControlSessionId, controlSessionId, type SessionId, sessionId } from "../../src/bridge/ids.ts";
import type {
	AdmissionReceipt,
	BridgeCapabilities,
	BridgeFrame,
	BridgeKey,
	BridgeScreen,
	CommandStatus,
	ControlLoss,
	ControlSession,
	GamePort,
	InputStatus,
	PortResult,
	StopReceipt,
	SubmitCommand,
	SubmitRefusal,
} from "../../src/bridge/port.ts";
import { PortError } from "../../src/bridge/port.ts";
import { READ_NAMES } from "../../src/bridge/frame-reads.ts";
import type { HelperRead } from "../../../mcsdk/src/public.ts";
import { OrderedSender } from "../../src/bridge/ordered-sender.ts";
import type { MotorCapability } from "../../src/bridge/domain.ts";
import type { ChatRead } from "../../src/bridge/chat.ts";
import type { GameEventRead } from "../../src/bridge/game-events.ts";
import { SimChat } from "./sim-chat.ts";
import { SimModEvents } from "./sim-mod-events.ts";
import { SimSubtitles } from "./sim-subtitles.ts";
import type { SubtitleRead } from "../../src/bridge/subtitles.ts";
import type { AppliedRecord, HoldInterval, RevokeRecord } from "./bridge-log.ts";
import { type Measured, MeasuredHold } from "./measured-hold.ts";
import { carrying, type SimFrameOptions, SimFrames } from "./sim-frame.ts";
import { type Pending, SimCommands } from "./sim-commands.ts";
import { SimFaults } from "./sim-faults.ts";

export type SimOptions = SimFrameOptions & {
	clock: Clock;
	/** The bridge clock reads the process clock plus this. The agent must not assume they agree. */
	bridgeOffsetMs?: number;
	/** One-way transport delay of every call. */
	transportMs?: number;
	tickMs?: number;
	queueMax?: number;
	capabilities?: readonly MotorCapability[];
	/** False plays a mod older than `aim`, which answers one 400. */
	aims?: boolean;
	/** The most chat arrivals the game client holds. */
	chatCapacity?: number;
	/** The run has `subtitles` on: `readSubtitles` answers the game's `subtitles` changes instead of null. */
	subtitles?: boolean;
};

/** Faults of the chat calls a test can set: the mod serves the call, and the answer is lost on the way back. */
export type ChatFaults = { loseReadResponses: number; loseSendResponses: number };

const WATCHDOG_MS = 3000;

/**
 * The bridge, in memory. It enforces what the mod does: one control session owns the keys,
 * a command carries a generation, a sequence, an id and a deadline on the bridge's own clock, a revoke installs its fence at once,
 * the game tick applies or discards queued commands and releases expired holds, and a command id seen twice gets its first receipt.
 */
export class GameSim implements GamePort {
	/** The game client's chat. A test makes messages arrive with `chat.arrive`. */
	readonly chat: SimChat;
	/** The game client's caption rows. A test draws them with `captions.draw`. */
	readonly captions: SimSubtitles;
	/** The game client's hurt, whisper and connection events. A test makes them with `modEvents.happen`. */
	readonly modEvents: SimModEvents;
	readonly chatFaults: ChatFaults = { loseReadResponses: 0, loseSendResponses: 0 };
	readonly applied: AppliedRecord[] = [];
	readonly revokes: RevokeRecord[] = [];
	readonly holds: HoldInterval[] = [];
	boot: BootId;
	private bootNo = 1;
	/** Makes the boot ids of this bridge differ from those of any other bridge, as two real bridge processes would. */
	private readonly salt = Math.random().toString(16).slice(2, 8);
	private generation = 0;
	private sessionNo = 0;
	private session: ControlSessionId | null = null;
	/** The session `acquire` last gave the port. */
	private handedOut: ControlSessionId | null = null;
	private hearLoss: (loss: ControlLoss) => void = () => undefined;
	private lastSequence = 0;
	private readonly sender = new OrderedSender();
	private readonly commands = new SimCommands();
	private readonly frames: SimFrames;
	private held: { keys: readonly BridgeKey[]; until: number; commandId: CommandId; interval: HoldInterval } | null = null;
	private readonly measured = new MeasuredHold();
	private lastInputAt = 0;
	private releasedAt: number | null = null;
	/** The commands applied since the last frame, which it is the first to show. */
	private unframed: CommandId[] = [];
	private releaseNeeded = false;
	private running = false;
	private readonly offset: number;
	private readonly transport: number;
	private readonly tick: number;
	private readonly queueMax: number;
	private readonly caps: readonly MotorCapability[];
	/** Faults a test can set. */
	readonly faults = new SimFaults();

	constructor(private readonly options: SimOptions) {
		this.offset = options.bridgeOffsetMs ?? 7_000_000;
		this.transport = options.transportMs ?? 4;
		this.tick = options.tickMs ?? 50;
		this.queueMax = options.queueMax ?? 16;
		this.caps = options.capabilities ?? ["move", "look", "interact", "ui"];
		this.frames = new SimFrames(options);
		this.boot = this.bootId();
		this.chat = new SimChat({ salt: this.salt, capacity: options.chatCapacity });
		this.captions = new SimSubtitles(this.salt);
		this.modEvents = new SimModEvents(this.salt);
	}

	private bootId = (): BootId => bootId(`bridge-boot-${this.salt}-${this.bootNo}`);
	private nowBridge = (): number => this.options.clock.now() + this.offset;

	/** The bridge's clock now. A hold that has not ended yet is checked against it. */
	readonly bridgeNow = (): number => this.nowBridge();
	private latency = (): Promise<void> => this.options.clock.sleep(this.transport + this.faults.extraTransportMs);

	/** The bridge's game loop: world, held keys, queue and frames, every tick. */
	async start(): Promise<void> {
		this.running = true;
		this.renderFrame();

		while (this.running) {
			await this.options.clock.sleep(this.tick);
			this.step();
		}
	}
	stop(): void {
		this.running = false;
	}

	private step(): void {
		const { clock, world } = this.options;
		const now = this.nowBridge();

		if (this.releaseNeeded) {
			this.release(now);
			this.measured.release(now, world.feet);
		}

		for (const p of this.commands.take()) this.apply(p, now);

		if (this.held !== null && (this.held.until <= now || now - this.lastInputAt > WATCHDOG_MS)) this.release(now);

		if (this.measured.due(now)) this.measured.release(now, world.feet);
		world.step(this.tick, clock.now(), new Set(this.held?.keys ?? []));
		this.noteMoved(this.measured.settle(now, world.feet));

		for (const message of world.takeSystemMessages()) this.chat.arrive(null, message);
		this.renderFrame();
	}

	private renderFrame(): void {
		if (this.faults.stallMode === "frozen" && this.options.clock.now() < this.faults.stallFramesUntil && this.frames.newest !== null) return;
		const seq = this.frames.capture(this.boot, this.nowBridge(), this.options.clock.now());

		for (const command of this.unframed.splice(0)) {
			const status = this.commands.statuses.get(command);

			if (status !== undefined) this.commands.statuses.set(command, { ...status, firstFrame: { seq, at: bridgeInstant(this.nowBridge()) } });
		}
	}

	private apply(p: Pending, now: number): void {
		const status = this.commands.statuses.get(p.commandId)!;

		const { world, clock } = this.options;
		const unapplied = this.unapplied(p, now);

		if (unapplied !== null) {
			this.commands.statuses.set(p.commandId, { ...status, ...unapplied, endedAt: bridgeInstant(now) });

			return;
		}

		this.lastInputAt = now;
		this.applied.push({
			commandId: p.commandId,
			boot: this.boot,
			generation: p.generation,
			acceptedGenerationAtApply: this.generation,
			sequence: p.sequence,
			kind: p.input.kind,
			deadline: p.deadline,
			appliedAt: now,
			appliedClock: clock.now(),
			revokesInstalled: this.revokes.length,
		});
		this.commands.statuses.set(p.commandId, { ...status, state: "applied", appliedAt: bridgeInstant(now) });
		this.unframed.push(p.commandId);
		const { input } = p;

		switch (input.kind) {
			case "hold": {
				if (this.held !== null) this.release(now);
				const interval: HoldInterval = { commandId: p.commandId, boot: this.boot, from: now, to: null, deadline: p.deadline, fromClock: clock.now(), toClock: null };
				this.holds.push(interval);
				this.held = { keys: input.keys, until: p.deadline, commandId: p.commandId, interval };

				if (input.measure === true) this.noteMoved(this.measured.start(p.commandId, world.feet, p.deadline));
				else this.measured.extend(p.deadline);
				break;
			}

			case "release":
				this.release(now);
				this.measured.release(now, world.feet);
				break;
			case "look":
				this.commands.statuses.set(p.commandId, { ...status, state: "applied", appliedAt: bridgeInstant(now), turn: world.look(clock.now(), input) });
				break;
			case "aim":
				this.commands.statuses.set(p.commandId, { ...status, state: "applied", appliedAt: bridgeInstant(now), turn: world.aim(clock.now(), input) });
				break;
			case "tap":
				world.tap(input.key);
				break;
			case "click":
				world.click({ ...input, screen: world.screenId });
				break;
		}
	}

	/** How the tick ends `p` without applying it: past its deadline, under an old generation, or a click on a screen gone or one that takes none; null when it applies. */
	private unapplied(p: Pending, now: number): Pick<CommandStatus, "state" | "reason"> | null {
		if (p.deadline <= now) return { state: "expired" };

		if (p.generation !== this.generation) return { state: "revoked" };

		if (p.input.kind === "click" && p.screen !== this.options.world.screenId) return { state: "rejected", reason: "stale-screen" };

		if (p.input.kind === "click" && !this.options.world.takesClick()) return { state: "rejected", reason: "screen-not-clickable" };

		return null;
	}

	/** Reports a measurement that ended on the status of the command that started it. */
	private noteMoved(measured: Measured | null): void {
		if (measured === null) return;
		const status = this.commands.statuses.get(measured.commandId);

		if (status !== undefined) this.commands.statuses.set(measured.commandId, { ...status, moved: measured.moved });
	}

	private release(now: number): void {
		this.releaseNeeded = false;

		if (this.held !== null) {
			this.held.interval.to = now;
			this.held.interval.toClock = this.options.clock.now();
			this.held = null;
		}

		this.releasedAt = now;
	}

	async capabilities(): PortResult<BridgeCapabilities> {
		await this.latency();

		return Result.ok({ boot: this.boot, capabilities: this.caps, screenReported: true });
	}

	async time(): PortResult<BridgeInstant> {
		await this.latency();
		const answer = bridgeInstant(this.nowBridge());
		await this.latency();

		return Result.ok(answer);
	}

	async readScreen(): PortResult<BridgeScreen | null> {
		await this.latency();

		return Result.ok({ boot: this.boot, screenId: this.options.world.screenId, screen: this.options.world.screenState() });
	}

	/** Whether each frame request asked for pixels, in order. */
	readonly pixelsAsked: boolean[] = [];

	async newestFrame(pixels = true, reads: readonly HelperRead[] = READ_NAMES): PortResult<BridgeFrame | null> {
		this.pixelsAsked.push(pixels);
		await this.latency();
		const clockNow = this.options.clock.now();

		if (this.faults.stallMode === "503" && clockNow < this.faults.stallFramesUntil) return Result.ok(null);

		const newest = this.frames.newest;

		if (newest === null) return Result.ok(null);

		return Result.ok({ ...carrying(newest.frame, reads), png: pixels ? newest.frame.png : null, ageMsAtFetch: clockNow - newest.at });
	}

	async acquire(_session: SessionId): PortResult<ControlSession> {
		await this.latency();
		const session = this.install("control");
		this.handedOut = session;

		return Result.ok({ id: session, generation: this.generation, boot: this.boot });
	}

	async retake(lost: ControlSessionId): PortResult<ControlSession | null> {
		await this.latency();

		if (this.session !== null && this.session !== lost) return Result.ok(null);

		return this.acquire(sessionId("retake"));
	}

	listenControlLoss(hear: (loss: ControlLoss) => void): void {
		this.hearLoss = hear;
	}

	/** Ends the session the port took last as a lapsed lease does on the mod, unless another sender replaced it already, and tells the port's listener of the loss. */
	loseControl(reason = "renewal lease elapsed"): void {
		const lost = this.handedOut;

		if (lost === null) return;

		if (this.session === lost) {
			this.session = null;
			this.commands.revokeQueued(this.nowBridge());
			this.releaseNeeded = true;
			this.releasedAt = null;
		}

		this.handedOut = null;
		this.hearLoss({ session: lost, at: this.options.clock.now(), expiresAt: this.options.clock.now(), reason });
	}

	/** Another sender's acquire: it replaces the session, and the port is not told. */
	takeOver(): void {
		this.install("foreign");
	}

	private install(name: string): ControlSessionId {
		this.generation += 1;
		this.sessionNo += 1;
		this.session = controlSessionId(`${name}-${this.bootNo}-${this.sessionNo}`);
		this.lastSequence = 0;
		this.commands.revokeQueued(this.nowBridge());
		this.releaseNeeded = true;
		this.releasedAt = null;

		return this.session;
	}

	submit(args: SubmitCommand, signal?: AbortSignal): PortResult<AdmissionReceipt> {
		const owner = this.handedOut;

		return this.sender.submit(() => this.send(args), { signal, lost: () => this.handedOut !== owner });
	}

	private async send(args: SubmitCommand): PortResult<AdmissionReceipt> {
		if (this.faults.take("dropSubmits")) {
			await this.latency();

			return Result.err(new PortError({ message: "submit lost before it arrived" }));
		}

		await this.latency();
		const receipt = this.admitSubmit(args);

		if (this.faults.take("loseResponses")) return Result.err(new PortError({ message: "submit response lost" }));

		await this.latency();

		return Result.ok(receipt);
	}

	private admitSubmit(args: SubmitCommand): AdmissionReceipt {
		const known = this.commands.duplicateOf(args.commandId);

		if (known !== undefined) return known;
		const now = this.nowBridge();
		const refuse = (reason: SubmitRefusal): AdmissionReceipt => this.commands.refuse(args.commandId, this.boot, reason, now);

		if (args.input.kind === "aim" && this.options.aims === false) return refuse("unknown-input");

		if (args.sourceFrame.boot !== this.boot) return refuse("boot-mismatch");

		if (args.session !== this.session || args.generation !== this.generation) return refuse("stale-generation");

		if (args.sequence <= this.lastSequence) return refuse("bad-sequence");

		if (args.deadline <= now) return refuse("expired");

		if (this.commands.queued >= this.queueMax) return refuse("queue-full");
		this.lastSequence = args.sequence;
		const { commandId, generation, sequence, input, deadline } = args;

		return this.commands.admit({ commandId, generation, sequence, input, deadline, admittedAt: now, screen: this.frames.screenOf(args.sourceFrame.seq) }, this.boot);
	}

	async revoke(session: ControlSessionId, generation: number): PortResult<StopReceipt> {
		await this.latency();

		if (this.faults.take("dropStops")) return Result.err(new PortError({ message: "stop lost before it arrived" }));
		const now = this.nowBridge();

		if (session === this.session) {
			this.generation = Math.max(this.generation, generation);
			this.revokes.push({ boot: this.boot, generation: this.generation, installedAt: now });
			this.commands.revokeQueued(this.nowBridge());
			this.releaseNeeded = true;
			this.releasedAt = null;
		}

		if (this.faults.take("loseStopResponses")) return Result.err(new PortError({ message: "stop response lost" }));

		await this.latency();

		return Result.ok({ generation: this.generation, installedAt: bridgeInstant(now) });
	}

	async status(_session: ControlSessionId): PortResult<InputStatus> {
		await this.latency();

		return Result.ok({
			boot: this.boot,
			generation: this.generation,
			commands: [...this.commands.statuses.values()].slice(-64),
			held: this.held?.keys ?? [],
			releasedAt: this.releasedAt === null ? null : bridgeInstant(this.releasedAt),
			pace: { fps: 1000 / this.tick, tickIntervalMs: this.tick },
		});
	}

	async readChat(after: number): PortResult<ChatRead> {
		await this.latency();
		const read = this.chat.read(after);
		await this.latency();

		if (this.chatFaults.loseReadResponses > 0) {
			this.chatFaults.loseReadResponses -= 1;

			return Result.err(new PortError({ message: "chat read response lost" }));
		}

		return Result.ok(read);
	}

	async readSubtitles(after: number): PortResult<SubtitleRead | null> {
		await this.latency();

		return Result.ok(this.options.subtitles === true ? this.captions.read(after) : null);
	}

	async readGameEvents(after: number): PortResult<GameEventRead> {
		await this.latency();

		return Result.ok(this.modEvents.read(after));
	}

	async sendChat(id: ChatSendId, text: string): PortResult<void> {
		await this.latency();
		this.chat.send(id, text);
		await this.latency();

		if (this.chatFaults.loseSendResponses > 0) {
			this.chatFaults.loseSendResponses -= 1;

			return Result.err(new PortError({ message: "chat send response lost" }));
		}

		return Result.ok(undefined);
	}

	/** The bridge restarts: a new boot id, nothing held, no memory of commands, and a new chat boot. The world goes on. */
	restart(): void {
		this.chat.reboot();
		this.captions.reboot();
		this.modEvents.reboot();
		this.bootNo += 1;
		this.boot = this.bootId();
		this.generation = 0;
		this.session = null;
		this.commands.clear();
		this.held = null;
		this.measured.clear();
		this.unframed = [];
		this.releaseNeeded = false;
		this.releasedAt = null;
		this.lastSequence = 0;
		this.frames.newest = null;
	}

	/** Keys held right now, for tests that look at the world rather than the log. */
	get heldKeys(): readonly BridgeKey[] {
		return this.held?.keys ?? [];
	}
}
