import type { BoundedText, ObservationId } from "../../src/player/ids.ts";
import { eventId, instant, text, type BootId, type DecisionId, type EventId, type Instant, type SessionId } from "../../src/player/ids.ts";
import type { ActionProposal, DecisionBasis, DecisionReply, EventBody, MotorCapability, ObservationMeta, PlayerSession, SessionEvent, Transition, VisualSignal, Effect } from "../../src/player/domain.ts";
import { initialSession, reduce } from "../../src/player/reduce.ts";
import { basisOf } from "../../src/player/packet.ts";

export const SESSION = "s1" as SessionId;
export const BOOT = "boot-1" as BootId;
export const ALL_CAPS: readonly MotorCapability[] = ["move", "look", "interact", "ui"];
export const profile = { name: text("Lamo", 60), about: text("A player who likes to build.", 100) };

/** A session driven event by event, with its own event ids and clock. */
export class Rig {
	state: PlayerSession = initialSession({ id: SESSION, profile });
	journal: SessionEvent[] = [];
	effects: Effect[] = [];
	t = 1_000;
	private seq = 0;
	private frame = 0;

	send(body: EventBody, at: number = this.t): Transition {
		this.t = Math.max(this.t, at);
		const event = { ...body, id: eventId(++this.seq) as EventId, at: instant(this.t) as Instant } as SessionEvent;
		const transition = reduce(this.state, event);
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
		return { id: `o${this.frame}` as ObservationId, bridgeBoot: "bb-1" as BootId, frameSeq: this.frame, capturedAtUtc: `2026-10-10T10:00:${String(this.frame % 60).padStart(2, "0")}Z`, receivedAt: instant(this.t), captureAgeUpperMs: ageMs, image: { sha256: `sha${this.frame}`, bytes: 100 } };
	}

	signal(signal: (o: ObservationMeta) => VisualSignal): this {
		const observation = this.observation();
		this.send({ kind: "visual", observation, signal: signal(observation) });
		return this;
	}

	/** Starts a driver or fast decision on a fresh frame, as the scheduler would. Returns what the reply needs. */
	start(path: "driver" | "fast" = "driver", ageMs = 50): { decision: DecisionId; basis: DecisionBasis; observation: ObservationMeta } {
		const observation = this.observation(ageMs);
		const decision = `d${this.state.counters.decision + 1}` as DecisionId;
		const basis = basisOf(this.state, observation, path);
		this.send({ kind: "decision-started", decision, basis, observation, packetSha: "x", size: { strategy: "card", tokens: 0, chars: 0, images: 1, historyLines: 0, omitted: {} } });
		return { decision, basis, observation };
	}

	reply(started: { decision: DecisionId; basis: DecisionBasis }, reply: DecisionReply): Transition {
		return this.send({ kind: "decision-returned", decision: started.decision, basis: started.basis, reply });
	}
}

export const move = (direction: "forward" | "back" | "left" | "right" = "forward", duration: 250 | 500 | 1000 = 500): ActionProposal => ({
	intent: { kind: "move", direction, gait: "walk", jump: false, duration },
	stopWhen: [],
	reason: text("go", 20),
});

export const t = (s: string): BoundedText => text(s, 200);
