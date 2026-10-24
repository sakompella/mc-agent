import type { Message } from "@earendil-works/pi-ai";
import { SUMMARY_MARK } from "../src/compaction.ts";
import type { ActionMode, AgentSession, EventBody, MotorCapability, ObservationMeta, SessionEvent, Transition, VisualSignal, Effect, ActionProposal, DecisionBasis } from "../../sandbox/src/bridge/domain.ts";
import type { ChatArrival } from "../../sandbox/src/bridge/chat.ts";
import type { BoundedText, DecisionId } from "../../sandbox/src/bridge/ids.ts";
import { bootId, decisionId, duration, eventId, instant, observationId, sessionId, text } from "../../sandbox/src/bridge/ids.ts";
import { DEFAULT_REDUCE, initialSession, type ReduceConfig, reduce } from "../src/reduce.ts";
import { initialScreen, type ScreenState } from "../../sandbox/src/bridge/screen.ts";

export const SESSION = sessionId("s1");

export const BOOT = bootId("boot-1");

export const ALL_CAPS: readonly MotorCapability[] = ["move", "look", "interact", "ui"];

export const profile = { name: text("lamo", 60), about: text("A character who likes to build.", 100) };

export const t = (s: string): BoundedText => text(s, 500);

export const MOD_BOOT = bootId("mod-1");

/** A chat arrival the mod numbered `seq` in boot `boot`. A null sender is a system message. */
export const arrival = (seq: number, body: string, sender: string | null = "alex", own = false, boot = MOD_BOOT): ChatArrival => ({ boot, seq, sender: sender === null ? null : text(sender, 60), own, text: t(body) });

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
		const event = { ...body, id: eventId(++this.seq), at: instant(this.t) };
		const transition = reduce(this.state, event, this.config);
		this.state = transition.state;
		this.journal.push(event);
		this.effects.push(...transition.effects);

		return transition;
	}

	private chatSeq = 0;

	/** The mod receives a chat message and the session takes it in, as the next arrival of the same mod boot. */
	chat(body: string, sender: string | null = "alex"): Transition {
		this.chatSeq += 1;

		return this.send({ kind: "chat", arrival: arrival(this.chatSeq, body, sender) });
	}

	boot(capabilities: readonly MotorCapability[] = ALL_CAPS, opening = "", actionMode: ActionMode = "careful"): this {
		this.send({ kind: "boot", boot: BOOT, capabilities, bridge: null, opening, actionMode });

		return this;
	}

	advance(ms: number): this {
		this.t += ms;

		return this;
	}

	observation(ageMs = 50): ObservationMeta {
		this.frame += 1;

		return { id: observationId(`o${this.frame}`), bridgeBoot: bootId("bb-1"), frameSeq: this.frame, capturedAtUtc: "2026-10-10T10:00:00Z", receivedAt: instant(this.t), captureAgeUpperMs: ageMs, image: { sha256: `sha${this.frame}`, bytes: 100 } };
	}

	signal(signal: VisualSignal, screen: ScreenState = this.state.screen): this {
		this.send({ kind: "visual", observation: this.observation(), signal, screen });

		return this;
	}

	/** A movement or GUI decision started on a fresh frame, as the controllers do. */
	start(path: "instinct" | "movement" | "gui" = "movement", ageMs = 50) {
		const observation = this.observation(ageMs);
		const decision = decisionId(this.state.counters.decision + 1);
		const { control } = this.state;
		const basis: DecisionBasis = { observation: observation.id, safetyRevision: this.state.safetyRevision, instructionRevision: control.instruction?.revision ?? null, fence: control.fence, path, actionMode: control.actionMode };
		this.send({ kind: "decision-started", decision, basis, observation });

		return { decision, basis, observation };
	}

	returned(started: { decision: DecisionId; basis: DecisionBasis }, proposal: ActionProposal): Transition {
		return this.send({ kind: "decision-returned", decision: started.decision, path: started.basis.path === "direct" ? "movement" : started.basis.path, proposal });
	}

	/** The model sets a movement instruction, as the `move` tool does. */
	instruct(instruction = "walk to the tree ahead", ttlMs = 20_000): this {
		this.send({ kind: "instruction", instruction: { text: t(instruction), anchor: null, ttlMs: duration(ttlMs), progressWindowMs: duration(8000) }, observation: null });

		return this;
	}
}

export const move = (direction: "forward" | "back" | "left" | "right" = "forward", duration: 250 | 500 | 1000 = 500): ActionProposal => ({
	intent: { kind: "move", direction, gait: "walk", jump: false, duration },
	stopWhen: [],
	reason: t("go"),
});

export const gameScreen = (patch: Partial<ScreenState> = {}): ScreenState => ({ ...initialScreen(), ...patch });

/** The compaction summaries in these requests, each once, in the order they first appear. Each heads the request that carries it. */
export const summariesIn = (requests: readonly (readonly Message[])[]): string[] => {
	const heads = requests.flatMap((request) => {
		const first = request.find((m) => m.role === "user");
		const body = first === undefined ? "" : Array.isArray(first.content) ? first.content.map((b) => (b.type === "text" ? b.text : "")).join("\n") : first.content;

		return body.includes(SUMMARY_MARK) ? [body] : [];
	});

	return [...new Set(heads)];
};

/** How many of the user messages carry a picture. */
export const pictures = (messages: readonly Message[]): number => messages.filter((m) => m.role === "user" && Array.isArray(m.content) && m.content.some((b) => b.type === "image")).length;
