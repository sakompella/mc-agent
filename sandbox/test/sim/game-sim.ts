import { Result } from "better-result";
import type { Clock } from "../../src/bridge/clock.ts";
import { type BootId, type BridgeInstant, bootId, bridgeInstant, type ChatSendId, type CommandId, type ControlSessionId, controlSessionId, type SessionId, sessionId } from "../../src/bridge/ids.ts";
import type {
	AdmissionReceipt,
	BridgeCapabilities,
	BridgeFrame,
	BridgeInput,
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
import type { MotorCapability } from "../../src/bridge/domain.ts";
import type { Crosshair } from "../../src/bridge/crosshair.ts";
import type { Entities, FrameSize } from "../../src/bridge/entities.ts";
import type { HeightGrid } from "../../src/bridge/height-grid.ts";
import type { Cues } from "../../src/bridge/screen-cues.ts";
import type { Surfaces } from "../../src/bridge/surfaces.ts";
import type { Around } from "../../../mcsdk/src/public.ts";
import type { ChatRead } from "../../src/bridge/chat.ts";
import type { GameEventRead } from "../../src/bridge/game-events.ts";
import { encodeFrame } from "./render.ts";
import { SimChat } from "./sim-chat.ts";
import { SimModEvents } from "./sim-mod-events.ts";
import { SimSubtitles } from "./sim-subtitles.ts";
import type { SubtitleRead } from "../../src/bridge/subtitles.ts";
import type { World } from "./world.ts";

export type SimOptions = {
	clock: Clock;
	world: World;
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
	/** Serve this picture in every frame instead of the stand-in. The smoke run uses a real screenshot. */
	framePng?: Uint8Array;
	/** Serve this height grid with every frame in the game world, as the mod does on a run that switches it on; `world` serves rows the screen shows nothing of, with the world's near ground. */
	heightGrid?: HeightGrid | "world";
	/** Serve this crosshair target with every frame in the game world, as the mod does on a run that switches it on; `world` serves the world's own. */
	crosshair?: Crosshair | "world";
	/** Serve these entities in view with every frame in the game world, as the mod does on a run that switches it on. */
	entities?: Entities;
	/** Serve these visible surfaces with every frame in the game world, as the mod does on a run that switches it on; `world` serves the world's grove as the camera sees it. */
	visibleSurfaces?: Surfaces | "world";
	/** Serve this around read with every frame in the game world, as the mod does on a run that switches it on; `world` serves the world's grove and mobs as seen from the feet in every direction. */
	around?: Around | "world";
	/** Serve these drawn action cues with every frame in the game world, as the mod does on a run that switches it on. */
	screenCues?: Cues;
	/** The run has `subtitles` on: `readSubtitles` answers the game's `subtitles` changes instead of null. */
	subtitles?: boolean;
	/** Serve a frame this many ticks after it is captured, as the mod serves one only once it has read it back. */
	readbackTicks?: number;
	/** The frame size the bridge reports beside each frame; `SIM_FRAME_SIZE` unless given. */
	frameSize?: FrameSize;
};

/** The size of the default game window, which the simulator reports for its frames unless told another. */
export const SIM_FRAME_SIZE: FrameSize = { width: 854, height: 480 };

/** Faults a test can set on the bridge. */
export type Faults = { dropSubmits: number; loseResponses: number; stallFramesUntil: number; stallMode: "none" | "503" | "frozen"; extraTransportMs: number };

/** `screen` is the screen id of the frame the input was chosen on, as a click names it to the mod. */
type Pending = { commandId: CommandId; generation: number; sequence: number; input: BridgeInput; deadline: number; admittedAt: number; screen: number | null };

/** What the bridge applied, for the gates to check from outside the simulator's own logic. */
export type AppliedRecord = {
	commandId: CommandId;
	boot: BootId;
	generation: number;
	acceptedGenerationAtApply: number;
	sequence: number;
	kind: BridgeInput["kind"];
	deadline: number;
	appliedAt: number;
	appliedClock: number;
	revokesInstalled: number;
};

export type RevokeRecord = { boot: BootId; generation: number; installedAt: number };

/** A key held from a `hold` until the tick that released it. */
export type HoldInterval = { commandId: CommandId; boot: BootId; from: number; to: number | null; deadline: number; fromClock: number; toClock: number | null };

/** Faults of the chat calls a test can set: the mod serves the call, and the answer is lost on the way back. */
export type ChatFaults = { loseReadResponses: number; loseSendResponses: number };

const WATCHDOG_MS = 3000;

/** Blocks the feet move in one tick under which the mod counts the player as at rest. */
const REST_STEP = 0.01;

/** The longest the mod measures on after a hold's keys are released. */
const SETTLE_CAP_MS = 1000;

type Feet = { x: number; y: number; z: number };

const FRAME_SCREEN_MEMORY = 64;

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
	private pending: Pending[] = [];
	private receipts = new Map<CommandId, AdmissionReceipt>();
	private statuses = new Map<CommandId, CommandStatus>();
	private held: { keys: readonly BridgeKey[]; until: number; commandId: CommandId; interval: HoldInterval } | null = null;
	/**
	 * The measured hold running now, as the mod keeps it: the command that started it, where the feet were then, when its keys are due up, and once they
	 * are up, when they went and where the feet were at the last tick, to tell when the player is at rest.
	 */
	private span: { commandId: CommandId; from: Feet; until: number; releasedAt: number | null; last: Feet } | null = null;
	private lastInputAt = 0;
	private releasedAt: number | null = null;
	/** The commands applied since the last frame, which it is the first to show. */
	private unframed: CommandId[] = [];
	private releaseNeeded = false;
	private frame: BridgeFrame | null = null;
	/** Captured frames not yet read back, oldest first, with when each was captured on the process clock. */
	private readonly readingBack: { frame: BridgeFrame; at: number }[] = [];
	private frameSeq = 0;
	/** The screen id of each recent frame, by frame number. */
	private readonly frameScreens = new Map<number, number>();
	private running = false;
	private readonly offset: number;
	private readonly transport: number;
	private readonly tick: number;
	private readonly queueMax: number;
	private readonly caps: readonly MotorCapability[];
	/** Faults a test can set. */
	readonly faults: Faults = { dropSubmits: 0, loseResponses: 0, stallFramesUntil: 0, stallMode: "none", extraTransportMs: 0 };

	constructor(private readonly options: SimOptions) {
		this.offset = options.bridgeOffsetMs ?? 7_000_000;
		this.transport = options.transportMs ?? 4;
		this.tick = options.tickMs ?? 50;
		this.queueMax = options.queueMax ?? 16;
		this.caps = options.capabilities ?? ["move", "look", "interact", "ui"];
		this.boot = this.bootId();
		this.chat = new SimChat({ salt: this.salt, capacity: options.chatCapacity });
		this.captions = new SimSubtitles(this.salt);
		this.modEvents = new SimModEvents(this.salt);
	}

	private bootId = (): BootId => bootId(`bridge-boot-${this.salt}-${this.bootNo}`);
	private nowBridge = (): number => this.options.clock.now() + this.offset;

	/** The bridge's clock now. A hold that has not ended yet is checked against it. */
	bridgeNow(): number {
		return this.nowBridge();
	}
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
			this.releaseSpan(now);
		}

		for (const p of this.pending.splice(0)) this.apply(p, now);

		if (this.held !== null && (this.held.until <= now || now - this.lastInputAt > WATCHDOG_MS)) this.release(now);

		if (this.span !== null && this.span.until <= now) this.releaseSpan(now);
		world.step(this.tick, clock.now(), new Set(this.held?.keys ?? []));
		this.settleSpan(now);

		for (const message of world.takeSystemMessages()) this.chat.arrive(null, message);
		this.renderFrame();
	}

	private renderFrame(): void {
		if (this.faults.stallMode === "frozen" && this.options.clock.now() < this.faults.stallFramesUntil && this.frame !== null) return;
		this.frameSeq += 1;

		for (const command of this.unframed.splice(0)) {
			const status = this.statuses.get(command);

			if (status !== undefined) this.statuses.set(command, { ...status, firstFrame: { seq: this.frameSeq, at: bridgeInstant(this.nowBridge()) } });
		}

		this.frameScreens.set(this.frameSeq, this.options.world.screenId);
		this.frameScreens.delete(this.frameSeq - FRAME_SCREEN_MEMORY);
		const screen = this.options.world.screenState();
		const inGame = screen.kind === "game";

		const frame: BridgeFrame = {
			ref: { boot: this.boot, seq: this.frameSeq },
			screenId: this.options.world.screenId,
			png: this.options.framePng ?? encodeFrame(this.options.world.rendered(), this.frameSeq),
			size: this.options.frameSize ?? SIM_FRAME_SIZE,
			ageMsAtFetch: 0,
			capturedAtUtc: new Date(this.nowBridge()).toISOString(),
			screen,
			camera: this.options.world.camera(),
			inBlock: this.options.world.inBlock(),
			coordinates: this.options.world.coordinates(),
			heightGrid: inGame ? (this.options.heightGrid === "world" ? this.options.world.heightGrid() : (this.options.heightGrid ?? null)) : null,
			crosshair: inGame ? (this.options.crosshair === "world" ? this.options.world.crosshair() : (this.options.crosshair ?? null)) : null,
			entities: inGame ? (this.options.entities ?? null) : null,
			visibleSurfaces: inGame
				? this.options.visibleSurfaces === "world"
					? this.options.world.visibleSurfaces(this.options.frameSize ?? SIM_FRAME_SIZE)
					: (this.options.visibleSurfaces ?? null)
				: null,
			around: inGame ? (this.options.around === "world" ? this.options.world.around() : (this.options.around ?? null)) : null,
			screenCues: inGame ? (this.options.screenCues ?? null) : null,
		};

		this.readingBack.push({ frame, at: this.options.clock.now() });

		if (this.readingBack.length <= (this.options.readbackTicks ?? 0)) return;
		const served = this.readingBack.shift()!;
		this.frame = served.frame;
		this.capturedAt = served.at;
	}
	private capturedAt = 0;

	private apply(p: Pending, now: number): void {
		const status = this.statuses.get(p.commandId)!;

		if (p.deadline <= now) {
			this.statuses.set(p.commandId, { ...status, state: "expired", endedAt: bridgeInstant(now) });

			return;
		}

		if (p.generation !== this.generation) {
			this.statuses.set(p.commandId, { ...status, state: "revoked", endedAt: bridgeInstant(now) });

			return;
		}

		const { world, clock } = this.options;

		if (p.input.kind === "click" && p.screen !== world.screenId) {
			this.statuses.set(p.commandId, { ...status, state: "rejected", reason: "stale-screen", endedAt: bridgeInstant(now) });

			return;
		}

		if (p.input.kind === "click" && !world.takesClick()) {
			this.statuses.set(p.commandId, { ...status, state: "rejected", reason: "screen-not-clickable", endedAt: bridgeInstant(now) });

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
		this.statuses.set(p.commandId, { ...status, state: "applied", appliedAt: bridgeInstant(now) });
		this.unframed.push(p.commandId);
		const { input } = p;

		switch (input.kind) {
			case "hold": {
				if (this.held !== null) this.release(now);
				const interval: HoldInterval = { commandId: p.commandId, boot: this.boot, from: now, to: null, deadline: p.deadline, fromClock: clock.now(), toClock: null };
				this.holds.push(interval);
				this.held = { keys: input.keys, until: p.deadline, commandId: p.commandId, interval };

				if (input.measure === true) {
					this.endSpan();
					this.span = { commandId: p.commandId, from: world.feet, until: p.deadline, releasedAt: null, last: world.feet };
				} else if (this.span !== null && this.span.releasedAt === null) this.span.until = Math.max(this.span.until, p.deadline);
				break;
			}

			case "release":
				this.release(now);
				this.releaseSpan(now);
				break;
			case "look":
				this.statuses.set(p.commandId, { ...status, state: "applied", appliedAt: bridgeInstant(now), turn: world.look(clock.now(), input) });
				break;
			case "aim":
				this.statuses.set(p.commandId, { ...status, state: "applied", appliedAt: bridgeInstant(now), turn: world.aim(clock.now(), input) });
				break;
			case "tap":
				world.tap(input.key);
				break;
			case "click":
				world.click({ ...input, screen: world.screenId });
				break;
		}
	}

	/** Marks the measured hold's keys released, if one runs and they were not yet. */
	private releaseSpan(now: number): void {
		if (this.span === null || this.span.releasedAt !== null) return;
		this.span.releasedAt = now;
		this.span.last = this.options.world.feet;
	}

	/** Ends a released measurement at the first tick after its release where the feet barely moved, or a second after the release, as the mod does. */
	private settleSpan(now: number): void {
		if (this.span === null || this.span.releasedAt === null) return;
		const { feet } = this.options.world;
		const { last, releasedAt } = this.span;

		if (Math.hypot(feet.x - last.x, feet.y - last.y, feet.z - last.z) < REST_STEP || now >= releasedAt + SETTLE_CAP_MS) this.endSpan();
		else this.span.last = feet;
	}

	/** Ends the measured hold, if one runs, and reports how far the feet moved over it on the command that started it, to a tenth of a block. */
	private endSpan(): void {
		if (this.span === null) return;
		const { commandId, from } = this.span;
		const to = this.options.world.feet;
		const tenths = (blocks: number): number => Math.round(blocks * 10) / 10;
		const status = this.statuses.get(commandId);
		this.span = null;

		if (status !== undefined) this.statuses.set(commandId, { ...status, moved: { dx: tenths(to.x - from.x), dy: tenths(to.y - from.y), dz: tenths(to.z - from.z) } });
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

	async newestFrame(pixels = true): PortResult<BridgeFrame | null> {
		this.pixelsAsked.push(pixels);
		await this.latency();
		const clockNow = this.options.clock.now();

		if (this.faults.stallMode === "503" && clockNow < this.faults.stallFramesUntil) return Result.ok(null);

		if (this.frame === null) return Result.ok(null);

		return Result.ok({ ...this.frame, png: pixels ? this.frame.png : null, ageMsAtFetch: clockNow - this.capturedAt });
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
			this.dropPending("revoked");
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
		this.dropPending("revoked");
		this.releaseNeeded = true;
		this.releasedAt = null;

		return this.session;
	}

	private dropPending(state: "revoked"): void {
		for (const p of this.pending.splice(0)) this.statuses.set(p.commandId, { ...this.statuses.get(p.commandId)!, state, endedAt: bridgeInstant(this.nowBridge()) });
	}

	async submit(args: SubmitCommand): PortResult<AdmissionReceipt> {
		if (this.faults.dropSubmits > 0) {
			this.faults.dropSubmits -= 1;
			await this.latency();

			return Result.err(new PortError({ message: "submit lost before it arrived" }));
		}

		await this.latency();
		const receipt = this.admitSubmit(args);

		if (this.faults.loseResponses > 0) {
			this.faults.loseResponses -= 1;

			return Result.err(new PortError({ message: "submit response lost" }));
		}

		await this.latency();

		return Result.ok(receipt);
	}

	private admitSubmit(args: SubmitCommand): AdmissionReceipt {
		const known = this.receipts.get(args.commandId);

		if (known !== undefined) return { ...known, duplicate: true };
		const now = this.nowBridge();

		const refuse = (reason: SubmitRefusal): AdmissionReceipt => {
			const receipt: AdmissionReceipt = { commandId: args.commandId, boot: this.boot, duplicate: false, result: "rejected", reason };
			this.receipts.set(args.commandId, receipt);
			this.statuses.set(args.commandId, { commandId: args.commandId, state: reason === "expired" ? "expired" : "rejected", endedAt: bridgeInstant(now) });

			return receipt;
		};

		if (args.input.kind === "aim" && this.options.aims === false) return refuse("unknown-input");

		if (args.sourceFrame.boot !== this.boot) return refuse("boot-mismatch");

		if (args.session !== this.session || args.generation !== this.generation) return refuse("stale-generation");

		if (args.sequence <= this.lastSequence) return refuse("bad-sequence");

		if (args.deadline <= now) return refuse("expired");

		if (this.pending.length >= this.queueMax) return refuse("queue-full");
		this.lastSequence = args.sequence;
		this.pending.push({
			commandId: args.commandId,
			generation: args.generation,
			sequence: args.sequence,
			input: args.input,
			deadline: args.deadline,
			admittedAt: now,
			screen: this.frameScreens.get(args.sourceFrame.seq) ?? null,
		});
		const receipt: AdmissionReceipt = { commandId: args.commandId, boot: this.boot, duplicate: false, result: "admitted", admittedAt: bridgeInstant(now) };
		this.receipts.set(args.commandId, receipt);
		this.statuses.set(args.commandId, { commandId: args.commandId, state: "queued", receivedAt: bridgeInstant(now) });

		if (this.receipts.size > 512) {
			for (const oldest of this.receipts.keys()) {
				if (this.receipts.size <= 512) break;
				this.receipts.delete(oldest);
				this.statuses.delete(oldest);
			}
		}

		return receipt;
	}

	async revoke(session: ControlSessionId, generation: number): PortResult<StopReceipt> {
		await this.latency();
		const now = this.nowBridge();

		if (session === this.session) {
			this.generation = Math.max(this.generation, generation);
			this.revokes.push({ boot: this.boot, generation: this.generation, installedAt: now });
			this.dropPending("revoked");
			this.releaseNeeded = true;
			this.releasedAt = null;
		}

		await this.latency();

		return Result.ok({ generation: this.generation, installedAt: bridgeInstant(now) });
	}

	async status(_session: ControlSessionId): PortResult<InputStatus> {
		await this.latency();

		return Result.ok({
			boot: this.boot,
			generation: this.generation,
			commands: [...this.statuses.values()].slice(-64),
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
		this.pending = [];
		this.receipts.clear();
		this.statuses.clear();
		this.held = null;
		this.span = null;
		this.unframed = [];
		this.releaseNeeded = false;
		this.releasedAt = null;
		this.lastSequence = 0;
		this.frame = null;
	}

	/** Keys held right now, for tests that look at the world rather than the log. */
	get heldKeys(): readonly BridgeKey[] {
		return this.held?.keys ?? [];
	}
}

/**
 * The gates on what the bridge applied, checked from the logs. A command was applied only if the fence it carried was the newest,
 * no revoke with a newer generation had been installed before (the log's order decides, since a tick and a revoke can share a millisecond), and its deadline had not passed. No key stays held past the hold's deadline
 * by more than a tick plus the allowed clock error.
 */
export function checkBridgeLog(sim: GameSim, slackMs: number): string[] {
	const problems: string[] = [];

	for (const a of sim.applied) {
		if (a.appliedAt > a.deadline) problems.push(`${a.commandId} applied after its deadline`);

		if (a.generation !== a.acceptedGenerationAtApply) problems.push(`${a.commandId} applied under an old generation`);

		if (sim.revokes.slice(0, a.revokesInstalled).some((r) => r.boot === a.boot && r.generation > a.generation)) problems.push(`${a.commandId} applied after a newer revoke`);
	}

	for (const h of sim.holds) {
		const end = h.to ?? sim.bridgeNow();

		if (end > h.deadline + slackMs) problems.push(`${h.commandId} held ${end - h.deadline} ms past its deadline`);
	}

	return problems;
}
