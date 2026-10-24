import type { ChatArrival } from "../../sandbox/src/bridge/chat.ts";
import type { Clock } from "../../sandbox/src/bridge/clock.ts";
import type { Observation, ObservationMeta, VisualAnchor, VisualSignal } from "../../sandbox/src/bridge/domain.ts";
import type { FrameStore } from "./frames.ts";
import type { BootId, ObservationId } from "../../sandbox/src/bridge/ids.ts";
import { instant, observationId, text } from "../../sandbox/src/bridge/ids.ts";
import type { PictureReads } from "./picture-notes.ts";
import { REF_MEMORY } from "../../sandbox/src/bridge/bridge-port.ts";
import type { BridgeFrame, BridgeFrameRef, GamePortV2 } from "../../sandbox/src/bridge/port.ts";
import { unreportedScreen, type ScreenState } from "../../sandbox/src/bridge/screen.ts";

/** What a pixel check reads from a frame. Stage 3 reads real pixels. The simulator reads its stand-in. */
export type FrameFeatures = {
	/** Changes when the whole view jumps. */
	scene: string | number;
	/** Changes when the picture changes at all. Walking toward something changes it; standing still does not. */
	signature: string | number;
	tracking: boolean;
};

export interface FrameAnalyzer {
	features(png: Uint8Array): FrameFeatures | null;
}

export type HubConfig = {
	pollMs: number;
	/** No new frame for this long is a stall. */
	stallMs: number;
	/** Damage is reported at most this often, so a long fall is one event. */
	damageDebounceMs: number;
	/** A screen state that changed without a signal (the HUD, slots) reaches the session at most this often. */
	screenRefreshMs: number;
	/** The death screen and the death message in chat that come within this long of a death signal are the same death, however the frames and the chat reads interleave. */
	deathHoldMs: number;
};

export const DEFAULT_HUB: HubConfig = { pollMs: 100, stallMs: 1500, damageDebounceMs: 1000, screenRefreshMs: 1000, deathHoldMs: 3000 };

/** The reads are the mod's height grid, crosshair target and entities in view of the frame's moment, on runs that switch them on. They stay out of the observation, so nothing journals them. */
export type HubFrame = PictureReads & { observation: Observation; features: FrameFeatures };

export type HubEvent = { kind: "frame"; frame: HubFrame } | { kind: "stalled" } | { kind: "flowing" };

export type HubListener = (event: HubEvent) => void;

export interface ObservationHub {
	latest(): HubFrame | null;
	after(observation: ObservationId, signal: AbortSignal): Promise<HubFrame>;
}

/** What the game's death messages say. A message does not name the agent, so another player's death matches too. */
const DEATH_LINE = /\b(was slain|was shot|was killed|died|fell from|drowned|burned to death|blew up|starved|suffocated|hit the ground|went up in flames|was pricked|tried to swim in lava)\b/i;

/**
 * Polls the bridge into a latest-frame slot, one fetch at a time, and runs the cheap checks: the screen and the HUD from the mod's screen
 * state, a death from the death screen or from a system message in chat events, a lost target and a view jump from the pixels. It never reads evaluator files. A new frame replaces the slot, so a slow reader sees
 * the newest frame and never a backlog.
 */
export class FrameHub implements ObservationHub {
	private slot: HubFrame | null = null;
	private previous: { features: FrameFeatures; screen: ScreenState } | null = null;
	private lastSeq = -1;
	private lastBoot: BootId | null = null;
	private lastNewAt: number;
	private lastDamageAt = Number.NEGATIVE_INFINITY;
	private deathReported = false;
	private lastDeathAt = Number.NEGATIVE_INFINITY;
	/** The text of the newest system death message handed over since the last frame signal check. */
	private deathLine: string | null = null;
	private stalled = false;
	private running = false;
	private count = 0;
	private tracked: VisualAnchor | null = null;
	private readonly listeners = new Set<HubListener>();
	private readonly waiters: { after: ObservationId; resolve: (f: HubFrame) => void }[] = [];
	private readonly refs = new Map<ObservationId, BridgeFrameRef>();
	/** When the picture last changed at all. The movement progress check reads it. */
	lastChangeAt: number;
	/** Frames dropped without being looked at, because a newer one replaced them. */
	replaced = 0;

	constructor(
		private readonly port: Pick<GamePortV2, "newestFrame">,
		private readonly analyzer: FrameAnalyzer,
		private readonly store: FrameStore,
		private readonly clock: Clock,
		private readonly idPrefix: BootId,
		private readonly config: HubConfig = DEFAULT_HUB,
	) {
		this.lastNewAt = clock.now();
		this.lastChangeAt = clock.now();
	}

	subscribe(listener: HubListener): () => void {
		this.listeners.add(listener);

		return () => this.listeners.delete(listener);
	}

	/** Watch an anchor: a `tracking-lost` signal follows when the analyzer stops finding something there. */
	track(anchor: VisualAnchor | null): void {
		this.tracked = anchor;
	}

	/** The bridge's own name for a frame the hub made an observation of, for as long as it remembers it. */
	frameRefOf(id: ObservationId): BridgeFrameRef | null {
		return this.refs.get(id) ?? null;
	}

	/** The newest frame, whatever its age. */
	latest(): HubFrame | null {
		return this.slot;
	}

	after(observation: ObservationId, signal: AbortSignal): Promise<HubFrame> {
		if (this.slot !== null && this.slot.observation.id !== observation) return Promise.resolve(this.slot);

		return new Promise((resolve, reject) => {
			const waiter = { after: observation, resolve };
			this.waiters.push(waiter);
			signal.addEventListener(
				"abort",
				() => {
					this.waiters.splice(this.waiters.indexOf(waiter), 1);
					reject(signal.reason);
				},
				{ once: true },
			);
		});
	}

	async start(): Promise<void> {
		this.running = true;

		while (this.running) {
			await this.pollOnce();
			await this.clock.sleep(this.config.pollMs);
		}
	}

	stop(): void {
		this.running = false;
	}

	async pollOnce(): Promise<void> {
		const startedAt = this.clock.now();
		const fetched = await this.port.newestFrame();
		const now = this.clock.now();
		const frame = fetched.unwrapOr(null);

		if (frame === null || (frame.ref.seq === this.lastSeq && frame.ref.boot === this.lastBoot)) {
			if (!this.stalled && now - this.lastNewAt > this.config.stallMs) {
				this.stalled = true;
				this.emit({ kind: "stalled" });
			}

			return;
		}

		if (this.stalled) {
			this.stalled = false;
			this.emit({ kind: "flowing" });
		}

		this.lastNewAt = now;
		this.lastSeq = frame.ref.seq;
		this.lastBoot = frame.ref.boot;
		this.ingest(frame, startedAt, now);
	}

	private ingest(frame: BridgeFrame, startedAt: number, now: number): void {
		const features = this.analyzer.features(frame.png);

		if (features === null) return;
		this.count += 1;
		const image = this.store.put(frame.png);
		const screen = frame.screen ?? unreportedScreen();

		const meta: ObservationMeta = {
			id: observationId(`${this.idPrefix}-${this.count}`),
			bridgeBoot: frame.ref.boot,
			frameSeq: frame.ref.seq,
			capturedAtUtc: frame.capturedAtUtc,
			receivedAt: instant(now),
			captureAgeUpperMs: Math.ceil(frame.ageMsAtFetch + (now - startedAt)),
			image,
		};

		this.refs.set(meta.id, frame.ref);

		for (const oldest of this.refs.keys()) {
			if (this.refs.size <= REF_MEMORY) break;
			this.refs.delete(oldest);
		}

		const signals = this.signalsFor(features, screen, now);

		if (signals.length > 0) this.store.pin(image);

		if (this.previous === null || this.previous.features.signature !== features.signature || this.previous.screen.kind !== screen.kind) this.lastChangeAt = now;
		const observation: Observation = { ...meta, signals, screen };

		if (this.slot !== null) this.replaced += 1;
		this.slot = { observation, features, heightGrid: frame.heightGrid, crosshair: frame.crosshair, entities: frame.entities };
		this.previous = { features, screen };

		for (const waiter of this.waiters.splice(0)) waiter.resolve(this.slot);
		this.emit({ kind: "frame", frame: this.slot });
	}

	/**
	 * The runtime hands every new chat arrival here. A system message (no sender) that words a death raises the death signal with the next
	 * frame, once: with the death screen up too, `deathReported` keeps it to one signal. A player's message never does, whatever it says.
	 */
	chatArrived(arrival: ChatArrival): void {
		if (arrival.sender === null && !arrival.own && DEATH_LINE.test(arrival.text)) this.deathLine = arrival.text;
	}

	private signalsFor(features: FrameFeatures, screen: ScreenState, now: number): VisualSignal[] {
		const before = this.previous;

		if (before === null) return [];
		const signals: VisualSignal[] = [];
		const deathLine = this.deathLine;
		this.deathLine = null;

		const health = screen.hud?.health ?? null;
		const healthBefore = before.screen.hud?.health ?? null;

		if (screen.kind === "game" && health !== null && health >= 10 && now - this.lastDeathAt >= this.config.deathHoldMs) this.deathReported = false;

		if ((screen.kind === "death" && before.screen.kind !== "death") || deathLine !== null) {
			this.lastDeathAt = now;

			if (!this.deathReported) {
				this.deathReported = true;
				signals.push({ kind: "death", seen: text(deathLine === null ? "the death screen is up" : `the chat says "${deathLine}"`, 200) });
			}
		} else if (health !== null && healthBefore !== null && health < healthBefore && now - this.lastDamageAt >= this.config.damageDebounceMs && !this.deathReported) {
			this.lastDamageAt = now;
			signals.push({ kind: "damage", from: healthBefore, to: health });
		}

		if (screen.kind !== before.screen.kind) signals.push({ kind: "screen", value: screen.kind });

		if (features.scene !== before.features.scene) signals.push({ kind: "scene-change" });

		if (this.tracked !== null && before.features.tracking && !features.tracking) signals.push({ kind: "tracking-lost", anchor: this.tracked.id });

		return signals;
	}

	private emit(event: HubEvent): void {
		for (const listener of this.listeners) listener(event);
	}
}
