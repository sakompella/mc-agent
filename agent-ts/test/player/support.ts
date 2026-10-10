import type { AgentSession, EventBody, MotorCapability, ObservationMeta, SessionEvent, Transition, VisualSignal, Effect, ActionProposal, DecisionBasis } from "../../src/player/domain.ts";
import type { BoundedText, BootId, DecisionId, EventId, Instant, ObservationId, SessionId } from "../../src/player/ids.ts";
import { eventId, instant, text } from "../../src/player/ids.ts";
import { DEFAULT_REDUCE, initialSession, type ReduceConfig, reduce } from "../../src/player/reduce.ts";
import { initialScreen, type ScreenState } from "../../src/player/screen.ts";

export const SESSION = "s1" as SessionId;
export const BOOT = "boot-1" as BootId;
export const ALL_CAPS: readonly MotorCapability[] = ["move", "look", "interact", "ui"];
export const profile = { name: text("lamo", 60), about: text("A character who likes to build.", 100) };

export const t = (s: string): BoundedText => text(s, 500);

/** A session driven event by event, with its own event ids and clock. */
export class Rig {
	state: AgentSession;
	journal: SessionEvent[] = [];
	effects: Effect[] = [];
	t = 1_000;
	private seq = 0;
	private frame = 0;

	constructor(private readonly config: ReduceConfig = DEFAULT_REDUCE) {
		this.state = initialSession(SESSION, profile);
	}

	send(body: EventBody, at: number = this.t): Transition {
		this.t = Math.max(this.t, at);
		const event = { ...body, id: eventId(++this.seq) as EventId, at: instant(this.t) as Instant } as SessionEvent;
		const transition = reduce(this.state, event, this.config);
		this.state = transition.state;
		this.journal.push(event);
		this.effects.push(...transition.effects);
		return transition;
	}

	boot(capabilities: readonly MotorCapability[] = ALL_CAPS): this {
		this.send({ kind: "boot", boot: BOOT, capabilities, bridge: null });
		return this;
	}

	advance(ms: number): this {
		this.t += ms;
		return this;
	}

	observation(ageMs = 50): ObservationMeta {
		this.frame += 1;
		return { id: `o${this.frame}` as ObservationId, bridgeBoot: "bb-1" as BootId, frameSeq: this.frame, capturedAtUtc: "2026-10-10T10:00:00Z", receivedAt: instant(this.t), captureAgeUpperMs: ageMs, image: { sha256: `sha${this.frame}`, bytes: 100 } };
	}

	signal(signal: VisualSignal, screen: ScreenState = this.state.screen): this {
		this.send({ kind: "visual", observation: this.observation(), signal, screen });
		return this;
	}

	/** A movement or GUI decision started on a fresh frame, as the controllers do. */
	start(path: "movement" | "gui" = "movement", ageMs = 50): { decision: DecisionId; basis: DecisionBasis; observation: ObservationMeta } {
		const observation = this.observation(ageMs);
		const decision = `d${this.state.counters.decision + 1}` as DecisionId;
		const { control } = this.state;
		const basis: DecisionBasis = { observation: observation.id, safetyRevision: this.state.safetyRevision, instructionRevision: control.instruction?.revision ?? null, fence: control.fence, path };
		this.send({ kind: "decision-started", decision, basis, observation });
		return { decision, basis, observation };
	}

	returned(started: { decision: DecisionId; basis: DecisionBasis }, proposal: ActionProposal): Transition {
		return this.send({ kind: "decision-returned", decision: started.decision, basis: started.basis, proposal });
	}

	/** The owner sets a movement instruction, as the `move` tool does. */
	instruct(instruction = "walk to the tree ahead", ttlMs = 20_000): this {
		this.send({ kind: "instruction", instruction: { text: t(instruction), anchor: null, ttlMs: ttlMs as never, progressWindowMs: 8000 as never }, observation: null });
		return this;
	}
}

export const move = (direction: "forward" | "back" | "left" | "right" = "forward", duration: 250 | 500 | 1000 = 500): ActionProposal => ({
	intent: { kind: "move", direction, gait: "walk", jump: false, duration },
	stopWhen: [],
	reason: t("go"),
});

export const gameScreen = (patch: Partial<ScreenState> = {}): ScreenState => ({ ...initialScreen(), ...patch });
